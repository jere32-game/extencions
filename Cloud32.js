// Cloud32 TurboWarp Extension v8.2 (Modo "Soy un tonto" mejorado)
// - Salas por prefijo: en la sala "sala32" la variable X viaja como "sala32:X" (el servidor no sabe de salas)
// - Reconexión automática con backoff, heartbeat y detección de conexión zombi
// - Apartado "Soy un tonto": Auto-clonación, etiquetas con nombre sobre clones, Player 1/2/3 automático y colisiones
(function(Scratch) {
  'use strict';

  if (!Scratch.extensions.unsandboxed) {
    throw new Error('Cloud32 requiere modo no aislado.');
  }

  const EXT_ID  = 'Cloud32';
  const WS_BASE = "wss://cloud32.wisp.uno";

  // ─── Parámetros de conexión ───
  const HEARTBEAT_MS       = 15000;
  const PONG_TIMEOUT_MS    = 10000;
  const CONNECT_TIMEOUT_MS = 12000;
  const RECONNECT_BASE_MS  = 500;
  const RECONNECT_MAX_MS   = 10000;
  const MAX_BUFFERED       = 512 * 1024;

  // ─── Salas ───
  const ROOM_SEP = ':';

  const HAT_OPCODES = {
    connected:    EXT_ID + '_whenConnected',
    disconnected: EXT_ID + '_whenDisconnected',
    userJoined:   EXT_ID + '_whenUserJoins',
    userLeft:     EXT_ID + '_whenUserLeaves',
    chat:         EXT_ID + '_whenChatReceived',
  };
  const VAR_HAT = EXT_ID + '_whenVarChanged';

  class Cloud32Extension {
    constructor() {
      // Conexión
      this._ws = null;
      this._connected = false;
      this._wantConnected = false;
      this._url = '';
      this._retries = 0;
      this._reconnectTimer = null;
      this._connectTimer = null;
      this._hbTimer = null;
      this._pongTimer = null;
      this._lastRx = 0;
      this._waiters = [];

      // Jugador / sala
      this._username = '';
      this._room = '';

      // Variables
      this._vars = {};
      this._lastVarName  = '';
      this._lastVarValue = '';
      this._outQueue = {};
      this._lastSentVars = {};

      // Hats
      this._pendingEvents = new Set();

      // Radar de jugadores
      this._rawUsers = [];
      this._users = [];
      this._lastJoinedUser = '';
      this._lastLeftUser = '';

      // Chat
      this._lastChatMsg = '';
      this._lastChatUser = '';

      // ─── Estado del modo "Soy un tonto" ───
      this._autoCloneSpriteId = null;     // ID del sprite maestro a clonar
      this._remoteClones = new Map();     // username -> RenderedTarget (clon en VM)
      this._cloneOwnerMap = new WeakMap();// RenderedTarget -> username
      this._lastAutoSync = 0;
      this._showCloneLabels = true;       // Muestra "Player X" encima de cada clon por defecto
      this._showChatBubbles = true;       // Muestra los mensajes del chat encima del clon
      this._chatBubbleUntil = new Map();  // username -> timestamp hasta cuándo mostrar chat
      this._chatBubbleText  = new Map();  // username -> texto del chat actual

      // Bucle principal de red + sincronización de clones (60 FPS)
      setInterval(() => {
        this._flush();
        this._tickAutoClone();
      }, 1000 / 60);

      if (typeof window !== 'undefined') {
        window.addEventListener('online', () => this._probe());
        document.addEventListener('visibilitychange', () => { if (!document.hidden) this._probe(); });
      }
    }

    getInfo() {
      return {
        id: EXT_ID,
        name: 'Cloud32 2.3',
        color1: '#2fff00',
        color2: '#22cc00',
        color3: '#119900',
        blocks: [
          { opcode: 'connect', blockType: Scratch.BlockType.COMMAND, text: 'conectar a [SERVER]', arguments: { SERVER: { type: Scratch.ArgumentType.STRING, defaultValue: WS_BASE + '/' } } },
          { opcode: 'disconnect', blockType: Scratch.BlockType.COMMAND, text: 'desconectar' },
          { opcode: 'isConnected', blockType: Scratch.BlockType.BOOLEAN, text: '¿conectado?' },

          { blockType: Scratch.BlockType.LABEL, text: '─── Salas ───' },
          { opcode: 'joinRoom', blockType: Scratch.BlockType.COMMAND, text: 'entrar a sala [ROOM]', arguments: { ROOM: { type: Scratch.ArgumentType.STRING, defaultValue: 'sala32' } } },
          { opcode: 'leaveRoom', blockType: Scratch.BlockType.COMMAND, text: 'salir de la sala' },
          { opcode: 'getRoom', blockType: Scratch.BlockType.REPORTER, text: 'mi sala' },

          { blockType: Scratch.BlockType.LABEL, text: '─── Jugadores & Radar ───' },
          { opcode: 'setUsername', blockType: Scratch.BlockType.COMMAND, text: 'usar nombre [NAME]', arguments: { NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Jugador1' } } },
          { opcode: 'getUsername', blockType: Scratch.BlockType.REPORTER, text: 'mi nombre' },
          { opcode: 'getUsersList', blockType: Scratch.BlockType.REPORTER, text: 'lista de jugadores (texto)' },
          { opcode: 'getUsersJSON', blockType: Scratch.BlockType.REPORTER, text: 'jugadores (JSON)' },
          { opcode: 'getUsersCount', blockType: Scratch.BlockType.REPORTER, text: 'cantidad de jugadores' },
          { opcode: 'isUserConnected', blockType: Scratch.BlockType.BOOLEAN, text: '¿jugador [NAME] conectado?', arguments: { NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Enemigo' } } },
          { opcode: 'whenUserJoins', blockType: Scratch.BlockType.HAT, text: 'cuando alguien entra', isEdgeActivated: false },
          { opcode: 'lastJoined', blockType: Scratch.BlockType.REPORTER, text: 'último en entrar' },
          { opcode: 'whenUserLeaves', blockType: Scratch.BlockType.HAT, text: 'cuando alguien sale', isEdgeActivated: false },
          { opcode: 'lastLeft', blockType: Scratch.BlockType.REPORTER, text: 'último en salir' },

          { blockType: Scratch.BlockType.LABEL, text: '─── Chat ───' },
          { opcode: 'sendChat', blockType: Scratch.BlockType.COMMAND, text: 'enviar mensaje de chat [MSG]', arguments: { MSG: { type: Scratch.ArgumentType.STRING, defaultValue: 'Hola!' } } },
          { opcode: 'whenChatReceived', blockType: Scratch.BlockType.HAT, text: 'cuando llega un mensaje de chat', isEdgeActivated: false },
          { opcode: 'lastChatMessage', blockType: Scratch.BlockType.REPORTER, text: 'último mensaje de chat' },
          { opcode: 'lastChatUser', blockType: Scratch.BlockType.REPORTER, text: 'quién envió el último mensaje' },

          { blockType: Scratch.BlockType.LABEL, text: '─── Variables Nube ───' },
          { opcode: 'setVar', blockType: Scratch.BlockType.COMMAND, text: 'poner nube [NAME] en [VALUE]', arguments: { NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'X' }, VALUE: { type: Scratch.ArgumentType.STRING, defaultValue: '0' } } },
          { opcode: 'getVar', blockType: Scratch.BlockType.REPORTER, text: 'nube [NAME]', arguments: { NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'X' } } },
          { opcode: 'whenVarChanged', blockType: Scratch.BlockType.HAT, text: 'cuando nube [NAME] cambia', isEdgeActivated: false, arguments: { NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'X' } } },
          { opcode: 'lastVarName',  blockType: Scratch.BlockType.REPORTER, text: 'última nube cambiada' },
          { opcode: 'lastVarValue', blockType: Scratch.BlockType.REPORTER, text: 'valor de última nube' },

          { blockType: Scratch.BlockType.LABEL, text: '─── Sistema ───' },
          { opcode: 'isReconnecting', blockType: Scratch.BlockType.BOOLEAN, text: '¿reconectando?' },
          { opcode: 'whenConnected', blockType: Scratch.BlockType.HAT, text: 'cuando me conecto', isEdgeActivated: false },
          { opcode: 'whenDisconnected', blockType: Scratch.BlockType.HAT, text: 'cuando me desconecto', isEdgeActivated: false },

          // ═══════════════════════ APARTADO: SOY UN TONTO ═══════════════════════
          { blockType: Scratch.BlockType.LABEL, text: '─── Soy un tonto ───' },
          {
            opcode: 'noobQuickPlay',
            blockType: Scratch.BlockType.COMMAND,
            text: 'entrar fácil como Player automático en sala [ROOM]',
            arguments: { ROOM: { type: Scratch.ArgumentType.STRING, defaultValue: 'mundo1' } }
          },
          {
            opcode: 'noobSetAutoPlayerName',
            blockType: Scratch.BlockType.COMMAND,
            text: 'ponerme como Player automático (Player 1, 2, 3...)'
          },
          {
            opcode: 'noobSetPlayerNumber',
            blockType: Scratch.BlockType.COMMAND,
            text: 'ponerme como Player [NUM]',
            arguments: { NUM: { type: Scratch.ArgumentType.NUMBER, defaultValue: 1 } }
          },
          {
            opcode: 'noobMyPlayerNumber',
            blockType: Scratch.BlockType.REPORTER,
            text: 'mi número de Player'
          },
          {
            opcode: 'noobEnableAutoClone',
            blockType: Scratch.BlockType.COMMAND,
            text: 'activar auto-clon en este sprite'
          },
          {
            opcode: 'noobDisableAutoClone',
            blockType: Scratch.BlockType.COMMAND,
            text: 'apagar auto-clon y borrar clones'
          },
          {
            opcode: 'noobToggleCloneLabels',
            blockType: Scratch.BlockType.COMMAND,
            text: 'mostrar nombre encima de cada clon [STATE]',
            arguments: {
              STATE: { type: Scratch.ArgumentType.STRING, menu: 'onOff', defaultValue: 'activado' }
            }
          },
          {
            opcode: 'noobToggleChatBubbles',
            blockType: Scratch.BlockType.COMMAND,
            text: 'mostrar chat en bocadillo sobre clones [STATE]',
            arguments: {
              STATE: { type: Scratch.ArgumentType.STRING, menu: 'onOff', defaultValue: 'activado' }
            }
          },
          {
            opcode: 'noobSpawnByPlayer',
            blockType: Scratch.BlockType.COMMAND,
            text: 'ir a posición inicial según mi Player (separación [DIST])',
            arguments: { DIST: { type: Scratch.ArgumentType.NUMBER, defaultValue: 60 } }
          },
          {
            opcode: 'noobIsRemoteClone',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '¿este clon es de otro jugador?'
          },
          {
            opcode: 'noobCloneOwner',
            blockType: Scratch.BlockType.REPORTER,
            text: 'qué Player es este clon'
          },
          {
            opcode: 'noobTouchingOtherPlayer',
            blockType: Scratch.BlockType.BOOLEAN,
            text: '¿tocando a otro jugador?'
          },
          {
            opcode: 'noobTouchedPlayerName',
            blockType: Scratch.BlockType.REPORTER,
            text: 'jugador que estoy tocando'
          },
          {
            opcode: 'noobGoToPlayer',
            blockType: Scratch.BlockType.COMMAND,
            text: 'ir hacia el jugador [NAME]',
            arguments: { NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Player 2' } }
          },
          {
            opcode: 'noobPlayerProp',
            blockType: Scratch.BlockType.REPORTER,
            text: '[PROP] del jugador [NAME]',
            arguments: {
              PROP: { type: Scratch.ArgumentType.STRING, menu: 'playerProps', defaultValue: 'x' },
              NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Player 2' }
            }
          }
        ],
        menus: {
          onOff: {
            acceptReporters: true,
            items: ['activado', 'desactivado']
          },
          playerProps: {
            acceptReporters: true,
            items: ['x', 'y', 'dirección', 'disfraz', 'tamaño']
          }
        }
      };
    }

    // ═══════════════════════ MODO: SOY UN TONTO ═══════════════════════

    // Conecta a la sala y te asigna automáticamente "Player 1", "Player 2", etc. según los que ya estén dentro
    async noobQuickPlay({ ROOM }) {
      this.joinRoom({ ROOM });
      await this.connect({ SERVER: WS_BASE + '/' });
      // Esperar brevemente la lista de usuarios (ulist) para no repetir número de Player
      await new Promise(r => setTimeout(r, 350));
      this.noobSetAutoPlayerName();
    }

    // Busca el primer "Player N" que no esté ocupado en la sala y te lo asigna
    noobSetAutoPlayerName() {
      let n = 1;
      while (this._users.includes('Player ' + n) && ('Player ' + n) !== this._username) {
        n++;
      }
      this.setUsername({ NAME: 'Player ' + n });
    }

    // Te pone manualmente como "Player 1", "Player 2", etc.
    noobSetPlayerNumber({ NUM }) {
      const n = Math.max(1, Math.floor(Number(NUM) || 1));
      this.setUsername({ NAME: 'Player ' + n });
    }

    // Devuelve tu número de Player (ej: si eres "Player 2" devuelve 2; si tienes otro nombre devuelve tu posición en la sala)
    noobMyPlayerNumber() {
      const match = /^Player\s*(\d+)$/i.exec(this._username);
      if (match) return Number(match[1]);
      const idx = this._users.indexOf(this._username);
      return idx !== -1 ? idx + 1 : 1;
    }

    // Activa la auto-clonación en el sprite actual
    noobEnableAutoClone(args, util) {
      const target = util?.target;
      if (!target || target.isStage) return;
      const original = target.sprite ? target.sprite.clones[0] : target;
      this._autoCloneSpriteId = original.id;
    }

    // Apaga el auto-clon y limpia los clones
    noobDisableAutoClone() {
      this._autoCloneSpriteId = null;
      this._clearAllRemoteClones();
    }

    // Activa o desactiva la etiqueta flotante encima de los clones
    noobToggleCloneLabels({ STATE }) {
      this._showCloneLabels = String(STATE).toLowerCase() === 'activado';
      if (!this._showCloneLabels) {
        for (const [, clone] of this._remoteClones) {
          this._setTargetBubble(clone, '');
        }
      }
    }

    // Activa o desactiva mostrar el chat en bocadillo sobre el clon que habló
    noobToggleChatBubbles({ STATE }) {
      this._showChatBubbles = String(STATE).toLowerCase() === 'activado';
    }

    // Coloca a cada Player en una coordenada X distinta para que no nazcan pegados
    noobSpawnByPlayer({ DIST }, util) {
      const target = util?.target;
      if (!target || target.isStage) return;
      if (this._cloneOwnerMap.has(target)) return;
      const num = this.noobMyPlayerNumber();
      const step = Number(DIST) || 60;
      // Player 1 en -90, Player 2 en -30, Player 3 en +30, etc.
      const x = ((num - 1) * step) - step;
      target.setXY(x, 0);
    }

    noobIsRemoteClone(args, util) {
      const target = util?.target;
      return Boolean(target && this._cloneOwnerMap.has(target));
    }

    noobCloneOwner(args, util) {
      const target = util?.target;
      if (!target) return '';
      return this._cloneOwnerMap.get(target) || this._username || '';
    }

    // Detecta si el sprite actual está tocando a algún clon de otro jugador
    noobTouchingOtherPlayer(args, util) {
      return this.noobTouchedPlayerName(args, util) !== '';
    }

    // Devuelve el nombre del jugador cuyo clon estás tocando (o vacío si no tocas a nadie)
    noobTouchedPlayerName(args, util) {
      const target = util?.target;
      if (!target || target.isStage) return '';
      for (const [user, clone] of this._remoteClones.entries()) {
        if (clone === target) continue;
        try {
          if (target.isTouchingObject(clone.sprite.name)) {
            // Verificar distancia precisa entre este target y el clon específico
            const dx = target.x - clone.x;
            const dy = target.y - clone.y;
            const hitRadius = Math.max(20, (target.size + clone.size) * 0.25);
            if (Math.hypot(dx, dy) <= hitRadius) return user;
          }
        } catch (_) {}
      }
      return '';
    }

    noobGoToPlayer({ NAME }, util) {
      const target = util?.target;
      if (!target || target.isStage) return;
      const state = this._getRemoteState(String(NAME).trim());
      if (state) target.setXY(state.x, state.y);
    }

    noobPlayerProp({ PROP, NAME }) {
      const state = this._getRemoteState(String(NAME).trim());
      if (!state) return 0;
      switch (String(PROP).toLowerCase()) {
        case 'x': return state.x;
        case 'y': return state.y;
        case 'dirección':
        case 'direccion': return state.dir;
        case 'disfraz': return state.costume;
        case 'tamaño':
        case 'tamano': return state.size;
        default: return 0;
      }
    }

    // Helper para dibujar el bocadillo de texto nativo de Scratch ("decir") encima de un clon
    _setTargetBubble(target, text) {
      const vm = Scratch.vm;
      if (!vm || !vm.runtime || !target) return;
      if (target._cloud32LastBubble === text) return;
      target._cloud32LastBubble = text;
      try {
        vm.runtime.emit('SAY', target, 'say', text);
      } catch (_) {}
    }

    _getRemoteState(username) {
      if (!username) return null;
      const raw = this.getVar({ NAME: '__ac_' + username });
      if (!raw) return null;
      try {
        const d = JSON.parse(raw);
        return {
          x: Number(d.x) || 0,
          y: Number(d.y) || 0,
          dir: Number(d.d) ?? 90,
          costume: Number(d.c) || 1,
          size: Number(d.s) || 100
        };
      } catch (_) {
        return null;
      }
    }

    _clearAllRemoteClones() {
      const vm = Scratch.vm;
      for (const [, cloneTarget] of this._remoteClones) {
        try {
          this._setTargetBubble(cloneTarget, '');
          if (vm && vm.runtime) vm.runtime.disposeTarget(cloneTarget);
        } catch (_) {}
      }
      this._remoteClones.clear();
    }

    _tickAutoClone() {
      const vm = Scratch.vm;
      if (!vm || !vm.runtime || !this._autoCloneSpriteId) return;

      const master = vm.runtime.getTargetById(this._autoCloneSpriteId);
      if (!master) {
        this._autoCloneSpriteId = null;
        this._clearAllRemoteClones();
        return;
      }

      const now = performance.now();

      // 1. Enviar mi posición/disfraz a la nube ~20 veces por segundo (cada 50ms)
      if (this._connected && this._username && (now - this._lastAutoSync >= 50)) {
        this._lastAutoSync = now;
        const payload = JSON.stringify({
          x: Math.round(master.x * 10) / 10,
          y: Math.round(master.y * 10) / 10,
          d: Math.round(master.direction),
          c: master.currentCostume + 1,
          s: Math.round(master.size)
        });
        this.setVar({ NAME: '__ac_' + this._username, VALUE: payload });
      }

      // 2. Eliminar clones de jugadores que ya salieron de la sala
      const activeOthers = this._connected
        ? this._users.filter(u => u && u !== this._username)
        : [];

      for (const [user, cloneTarget] of this._remoteClones.entries()) {
        if (!activeOthers.includes(user) || !vm.runtime.getTargetById(cloneTarget.id)) {
          try {
            this._setTargetBubble(cloneTarget, '');
            vm.runtime.disposeTarget(cloneTarget);
          } catch (_) {}
          this._remoteClones.delete(user);
        }
      }

      // 3. Crear o actualizar clones para cada jugador conectado en la sala
      for (const user of activeOthers) {
        const state = this._getRemoteState(user);
        if (!state) continue;

        let clone = this._remoteClones.get(user);
        if (!clone) {
          try {
            clone = master.makeClone();
            if (!clone) continue;
            vm.runtime.addTarget(clone);
            clone.setVisible(true);
            clone.setXY(state.x, state.y);
            this._remoteClones.set(user, clone);
            this._cloneOwnerMap.set(clone, user);
          } catch (e) {
            console.error('[Cloud32 AutoClone] Error creando clon:', e);
            continue;
          }
        }

        // Interpolación suave
        const lerpX = clone.x + (state.x - clone.x) * 0.35;
        const lerpY = clone.y + (state.y - clone.y) * 0.35;
        clone.setXY(lerpX, lerpY);
        clone.setDirection(state.dir);
        clone.setSize(state.size);
        if (clone.currentCostume !== state.costume - 1) {
          clone.setCostume(state.costume - 1);
        }

        // Etiqueta encima del clon (Chat temporal o Nombre del Player)
        const chatExp = this._chatBubbleUntil.get(user) || 0;
        if (this._showChatBubbles && now < chatExp) {
          this._setTargetBubble(clone, this._chatBubbleText.get(user) || '');
        } else if (this._showCloneLabels) {
          this._setTargetBubble(clone, user);
        } else {
          this._setTargetBubble(clone, '');
        }
      }
    }

    // ═══════════════════════ CONEXIÓN ═══════════════════════

    connect({ SERVER }) {
      let url = String(SERVER || '').trim() || (WS_BASE + '/');
      url = url.replace(/^http/i, 'ws');
      this._wantConnected = true;

      const ws = this._ws;
      const alive = ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING);
      if (!(alive && url === this._url)) {
        if (url !== this._url) {
          this._vars = {};
          this._outQueue = {};
          this._rawUsers = [];
          this._users = [];
        }
        this._url = url;
        this._retries = 0;
        this._open();
      }
      return this._waitConnected();
    }

    disconnect() {
      this._wantConnected = false;
      this._clearReconnect();
      if (this._ws) this._handleDown(this._ws);
      this._rawUsers = [];
      this._users = [];
      this._outQueue = {};
      this._clearAllRemoteClones();
      this._flushWaiters();
    }

    isConnected()    { return this._connected; }
    isReconnecting() { return this._wantConnected && !this._connected; }

    _open() {
      this._clearReconnect();
      this._detachSocket();
      this._connected = false;

      let ws;
      try { ws = new WebSocket(this._url); }
      catch (e) {
        console.error('[Cloud32] URL inválida:', this._url);
        this._wantConnected = false;
        this._flushWaiters();
        return;
      }
      this._ws = ws;

      this._connectTimer = setTimeout(() => {
        if (ws === this._ws && ws.readyState === WebSocket.CONNECTING) this._handleDown(ws);
      }, CONNECT_TIMEOUT_MS);

      ws.addEventListener('open', () => {
        if (ws !== this._ws) return;
        clearTimeout(this._connectTimer);
        this._connected = true;
        this._retries = 0;
        this._lastRx = performance.now();
        this._lastSentVars = {};
        this._startHeartbeat();
        if (this._wireName()) this._sendIdentity();
        this._fireHat('connected');
        this._flushWaiters();
      });

      ws.addEventListener('message', (evt) => {
        if (ws !== this._ws) return;
        this._lastRx = performance.now();
        let msg;
        try { msg = JSON.parse(evt.data); } catch (_) { return; }
        if (!msg || typeof msg !== 'object') return;
        try { this._handleMsg(msg); } catch (e) { console.error('[Cloud32] error procesando mensaje:', e); }
      });

      ws.addEventListener('close', () => this._handleDown(ws));
    }

    _detachSocket() {
      const ws = this._ws;
      if (!ws) return;
      this._ws = null;
      clearTimeout(this._connectTimer);
      this._stopHeartbeat();
      try { ws.close(); } catch (_) {}
    }

    _handleDown(ws) {
      if (ws !== this._ws) return;
      this._detachSocket();
      const wasConnected = this._connected;
      this._connected = false;
      if (wasConnected) this._fireHat('disconnected');
      if (this._wantConnected) this._scheduleReconnect();
      else this._flushWaiters();
    }

    _scheduleReconnect() {
      if (!this._wantConnected || this._reconnectTimer) return;
      const base  = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, this._retries));
      const delay = base * (0.5 + Math.random() * 0.5);
      this._retries++;
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        if (this._wantConnected) this._open();
      }, delay);
    }

    _clearReconnect() {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }

    _probe() {
      if (!this._wantConnected) return;
      const ws = this._ws;
      if (this._connected && ws && ws.readyState === WebSocket.OPEN) {
        this._ping(5000);
      } else if (!ws || ws.readyState !== WebSocket.CONNECTING) {
        this._retries = 0;
        this._open();
      }
    }

    _startHeartbeat() {
      this._stopHeartbeat();
      this._hbTimer = setInterval(() => this._ping(PONG_TIMEOUT_MS), HEARTBEAT_MS);
    }

    _stopHeartbeat() {
      clearInterval(this._hbTimer);
      clearTimeout(this._pongTimer);
      this._hbTimer = null;
      this._pongTimer = null;
    }

    _ping(timeoutMs) {
      const ws = this._ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const sentAt = performance.now();
      this._send({ cmd: 'ping' });
      clearTimeout(this._pongTimer);
      this._pongTimer = setTimeout(() => {
        if (ws === this._ws && this._lastRx < sentAt) this._handleDown(ws);
      }, timeoutMs);
    }

    _waitConnected() {
      if (this._connected) return Promise.resolve();
      return new Promise((resolve) => {
        const waiter = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          const i = this._waiters.indexOf(waiter);
          if (i !== -1) this._waiters.splice(i, 1);
          resolve();
        }, 8000);
        this._waiters.push(waiter);
      });
    }

    _flushWaiters() {
      const list = this._waiters;
      this._waiters = [];
      list.forEach(fn => fn());
    }

    _send(msg) {
      const ws = this._ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      try { ws.send(JSON.stringify(msg)); } catch (e) { console.error('[Cloud32] error al enviar:', e); }
    }

    // ═══════════════════════ SALAS ═══════════════════════

    _clean(s) { return String(s ?? '').split(ROOM_SEP).join('').trim(); }

    joinRoom({ ROOM }) { this._setRoom(this._clean(ROOM).slice(0, 24)); }
    leaveRoom()        { this._setRoom(''); }
    getRoom()          { return this._room; }

    _setRoom(room) {
      if (room === this._room) return;
      this._room = room;
      for (const k of this._pendingEvents) if (k.startsWith('var:')) this._pendingEvents.delete(k);
      this._clearAllRemoteClones();
      this._refreshUsers(false);
      if (this._connected) this._sendIdentity();
    }

    _wireName()     { return this._room ? this._room + ROOM_SEP + this._username : this._username; }
    _sendIdentity() { this._send({ cmd: 'setid', val: this._wireName() }); }
    _varKey(name)   { return this._room ? this._room + ROOM_SEP + name : name; }

    _split(wire) {
      const i = wire.indexOf(ROOM_SEP);
      return i === -1 ? { room: '', name: wire } : { room: wire.slice(0, i), name: wire.slice(i + 1) };
    }

    // ═══════════════════════ JUGADORES ═══════════════════════

    setUsername({ NAME }) {
      this._username = this._clean(NAME).slice(0, 20);
      if (this._connected) this._sendIdentity();
    }
    getUsername()   { return this._username; }
    getUsersList()  { return this._users.join(', '); }
    getUsersJSON()  { return JSON.stringify(this._users); }
    getUsersCount() { return this._users.length; }
    isUserConnected({ NAME }) { return this._users.includes(String(NAME).trim()); }
    lastJoined()    { return this._lastJoinedUser; }
    lastLeft()      { return this._lastLeftUser; }

    _roomUsers() {
      const out = [];
      for (const wire of this._rawUsers) {
        const { room, name } = this._split(String(wire));
        if (room === this._room && name && !out.includes(name)) out.push(name);
      }
      return out;
    }

    _refreshUsers(fire) {
      const mine   = this._roomUsers();
      const joined = mine.filter(u => !this._users.includes(u));
      const left   = this._users.filter(u => !mine.includes(u));
      this._users = mine;
      if (!fire) return;
      joined.forEach(u => { this._lastJoinedUser = u; this._fireHat('userJoined'); });
      left.forEach(u =>   { this._lastLeftUser = u;   this._fireHat('userLeft'); });
    }

    // ═══════════════════════ CHAT ═══════════════════════

    sendChat({ MSG }) {
      if (!this._connected) return;
      this._send({ cmd: 'gmsg', val: String(MSG) });
    }
    lastChatMessage() { return this._lastChatMsg; }
    lastChatUser()    { return this._lastChatUser; }

    // ═══════════════════════ VARIABLES ═══════════════════════

    setVar({ NAME, VALUE }) {
      if (!this._wantConnected) return;
      const key = this._varKey(String(NAME));
      const val = String(VALUE);
      if (this._lastSentVars[key] === val) return;
      this._outQueue[key] = val;
      this._lastSentVars[key] = val;
    }

    getVar({ NAME }) { return this._vars[this._varKey(String(NAME))] ?? ''; }
    lastVarName()    { return this._lastVarName; }
    lastVarValue()   { return this._lastVarValue; }

    _flush() {
      const ws = this._ws;
      if (!this._connected || !ws || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > MAX_BUFFERED) return;
      const queue = this._outQueue;
      const keys = Object.keys(queue);
      if (keys.length === 0) return;
      this._outQueue = {};
      for (const name of keys) this._send({ cmd: 'gvar', name: name, val: queue[name] });
    }

    _applyVarUpdate(wireName, val) {
      this._vars[wireName] = val;
      this._lastSentVars[wireName] = String(val ?? '');
      const { room, name } = this._split(wireName);
      if (room !== this._room) return;
      this._lastVarName  = name;
      this._lastVarValue = String(val ?? '');
      this._fireHat('var:' + name);
    }

    // ═══════════════════════ HATS ═══════════════════════

    whenConnected()     { return this._consumeEvent('connected'); }
    whenDisconnected()  { return this._consumeEvent('disconnected'); }
    whenUserJoins()     { return this._consumeEvent('userJoined'); }
    whenUserLeaves()    { return this._consumeEvent('userLeft'); }
    whenChatReceived()  { return this._consumeEvent('chat'); }
    whenVarChanged({ NAME }) { return this._consumeEvent('var:' + String(NAME)); }

    _fireHat(event) {
      this._pendingEvents.add(event);
      const vm = Scratch.vm;
      if (!vm) return;
      const opcode = event.startsWith('var:') ? VAR_HAT : HAT_OPCODES[event];
      if (!opcode) return;
      try { vm.runtime.startHats(opcode); } catch (e) { console.error('[Cloud32] startHats:', e); }
    }

    _consumeEvent(key) {
      return this._pendingEvents.delete(key);
    }

    // ═══════════════════════ MENSAJES DEL SERVIDOR ═══════════════════════

    _handleMsg(msg) {
      switch (msg.cmd) {
        case 'gvars':
          if (Array.isArray(msg.updates)) {
            for (const u of msg.updates) this._applyVarUpdate(String(u.name), u.val);
          }
          break;

        case 'gvar':
          this._applyVarUpdate(String(msg.name), msg.val);
          break;

        case 'gmsg': {
          const { room, name } = this._split(String(msg.origin?.username || ''));
          if (room !== this._room) break;
          this._lastChatMsg  = String(msg.val ?? '');
          this._lastChatUser = name;
          // Guardar mensaje para el bocadillo sobre el clon durante 3.5 segundos
          if (name) {
            this._chatBubbleText.set(name, this._lastChatMsg);
            this._chatBubbleUntil.set(name, performance.now() + 3500);
          }
          this._fireHat('chat');
          break;
        }

        case 'ulist':
          this._rawUsers = Array.isArray(msg.val) ? msg.val : [];
          this._refreshUsers(true);
          break;
      }
    }
  }

  Scratch.extensions.register(new Cloud32Extension());
})(Scratch);
