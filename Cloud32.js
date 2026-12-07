// Cloud32 TurboWarp Extension v8.7
// - Cámara instantánea en clones: el cambio de camX/camY se aplica sin lag para evitar desfasajes con paredes
// - Caché rápido de variables de Scratch para cámara y jugador
// - Permite elegir en qué objeto (sprite) se crean los clones remotos para optimizar rendimiento
(function(Scratch) {
  'use strict';

  if (!Scratch.extensions.unsandboxed) {
    throw new Error('Cloud32 requiere modo no aislado.');
  }

  const EXT_ID  = 'Cloud32';
  const WS_BASE = "wss://cloud32.wisp.uno";

  // ─── Parámetros de conexión ───
  const HEARTBEAT_MS         = 15000;
  const PONG_TIMEOUT_MS      = 10000;
  const CONNECT_TIMEOUT_MS   = 12000;
  const RECONNECT_BASE_MS    = 500;
  const RECONNECT_MAX_MS     = 10000;
  const MAX_BUFFERED         = 512 * 1024;
  const MAX_HISTORY_PER_USER = 180;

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

      // Jugador / sala normal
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
      this._noobSubRoom = '';
      this._autoCloneSourceId = null;
      this._autoCloneTargetId = null;
      this._remoteClones = new Map();      // username -> RenderedTarget
      this._cloneOwnerMap = new WeakMap(); // RenderedTarget -> username
      this._lastAutoSync = 0;
      this._showCloneLabels = true;
      this._showChatBubbles = true;
      this._chatBubbleUntil = new Map();
      this._chatBubbleText  = new Map();

      // Qué sincronizar (los 4: pos, dir, costume, size)
      this._syncMask = { pos: true, dir: true, costume: true, size: true };

      // Variables de Scratch para cámara y posición del jugador
      this._camVarX = '';
      this._camVarY = '';
      this._playerVarX = '';
      this._playerVarY = '';
      this._varRefCache = new Map();       // "targetId:varName" -> variable object
      this._prevCamX = null;
      this._prevCamY = null;

      // Delay / Historial (0 = desactivado, no hace nada)
      this._cloneDelayMs = 0;
      this._stateHistory = new Map();
      this._lastSeenRawState = new Map();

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
        name: 'Cloud32 2.6',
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
            opcode: 'noobQuickPlayNamed',
            blockType: Scratch.BlockType.COMMAND,
            text: 'entrar fácil en sala [ROOM] con nombre [NAME]',
            arguments: {
              ROOM: { type: Scratch.ArgumentType.STRING, defaultValue: 'mundo1' },
              NAME: { type: Scratch.ArgumentType.STRING, defaultValue: '' }
            }
          },
          {
            opcode: 'noobSetCustomName',
            blockType: Scratch.BlockType.COMMAND,
            text: 'ponerme nombre tonto [NAME]',
            arguments: { NAME: { type: Scratch.ArgumentType.STRING, defaultValue: 'Toñeca' } }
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
            opcode: 'noobJoinSubRoom',
            blockType: Scratch.BlockType.COMMAND,
            text: 'entrar a sub-sala tonta [ROOM]',
            arguments: { ROOM: { type: Scratch.ArgumentType.STRING, defaultValue: 'mundo1' } }
          },
          {
            opcode: 'noobLeaveSubRoom',
            blockType: Scratch.BlockType.COMMAND,
            text: 'salir de sub-sala tonta'
          },
          {
            opcode: 'noobGetCombinedRoom',
            blockType: Scratch.BlockType.REPORTER,
            text: 'mi sala combinada tonta'
          },
          {
            opcode: 'noobEnableAutoClone',
            blockType: Scratch.BlockType.COMMAND,
            text: 'activar auto-clon en objeto [SPRITE] sincronizando [SYNC]',
            arguments: {
              SPRITE: { type: Scratch.ArgumentType.STRING, menu: 'spriteTargets', defaultValue: 'este sprite' },
              SYNC: { type: Scratch.ArgumentType.STRING, menu: 'syncModes', defaultValue: 'todos' }
            }
          },
          {
            opcode: 'noobSetCloneTargetSprite',
            blockType: Scratch.BlockType.COMMAND,
            text: 'crear clones en objeto [SPRITE]',
            arguments: {
              SPRITE: { type: Scratch.ArgumentType.STRING, menu: 'spriteTargets', defaultValue: 'este sprite' }
            }
          },
          {
            opcode: 'noobSetSyncMode',
            blockType: Scratch.BlockType.COMMAND,
            text: 'sincronizar en auto-clon [SYNC]',
            arguments: {
              SYNC: { type: Scratch.ArgumentType.STRING, menu: 'syncModes', defaultValue: 'todos' }
            }
          },
          {
            opcode: 'noobDisableAutoClone',
            blockType: Scratch.BlockType.COMMAND,
            text: 'apagar auto-clon y borrar clones'
          },
          {
            opcode: 'noobSetCameraVars',
            blockType: Scratch.BlockType.COMMAND,
            text: 'usar variables de cámara X: [CAMX] Y: [CAMY]',
            arguments: {
              CAMX: { type: Scratch.ArgumentType.STRING, defaultValue: 'camX' },
              CAMY: { type: Scratch.ArgumentType.STRING, defaultValue: 'camY' }
            }
          },
          {
            opcode: 'noobSetPlayerPosVars',
            blockType: Scratch.BlockType.COMMAND,
            text: 'usar variables de jugador X: [PX] Y: [PY]',
            arguments: {
              PX: { type: Scratch.ArgumentType.STRING, defaultValue: 'playerX' },
              PY: { type: Scratch.ArgumentType.STRING, defaultValue: 'playerY' }
            }
          },
          {
            opcode: 'noobClearCustomPosVars',
            blockType: Scratch.BlockType.COMMAND,
            text: 'usar posición X/Y normal del sprite (quitar variables)'
          },
          {
            opcode: 'noobSetCloneDelay',
            blockType: Scratch.BlockType.COMMAND,
            text: 'poner delay de clones en [MS] ms (0 = nada)',
            arguments: { MS: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 } }
          },
          {
            opcode: 'noobGetCloneDelay',
            blockType: Scratch.BlockType.REPORTER,
            text: 'delay de clones (ms)'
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
            opcode: 'noobColorByPlayer',
            blockType: Scratch.BlockType.COMMAND,
            text: 'colorear según mi Player (paso [STEP])',
            arguments: { STEP: { type: Scratch.ArgumentType.NUMBER, defaultValue: 45 } }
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
            text: 'qué jugador es este clon'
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
          spriteTargets: {
            acceptReporters: true,
            items: '_getSpriteMenuItems'
          },
          onOff: {
            acceptReporters: true,
            items: ['activado', 'desactivado']
          },
          syncModes: {
            acceptReporters: true,
            items: [
              'todos',
              'solo posición (X, Y)',
              'solo dirección',
              'solo disfraz',
              'solo tamaño',
              'posición y dirección',
              'posición y disfraz',
              'posición, dirección y disfraz'
            ]
          },
          playerProps: {
            acceptReporters: true,
            items: ['x', 'y', 'dirección', 'disfraz', 'tamaño']
          }
        }
      };
    }

    _getSpriteMenuItems() {
      const items = ['este sprite'];
      const vm = Scratch.vm;
      if (vm && vm.runtime && Array.isArray(vm.runtime.targets)) {
        for (const t of vm.runtime.targets) {
          if (t && !t.isStage && t.isOriginal && t.sprite && t.sprite.name) {
            if (!items.includes(t.sprite.name)) {
              items.push(t.sprite.name);
            }
          }
        }
      }
      return items;
    }

    _resolveOriginalTarget(spriteChoice, utilTarget) {
      const vm = Scratch.vm;
      if (!vm || !vm.runtime) return null;
      const choice = String(spriteChoice ?? '').trim();

      if (!choice || choice.toLowerCase() === 'este sprite') {
        if (!utilTarget || utilTarget.isStage) return null;
        return utilTarget.sprite ? utilTarget.sprite.clones[0] : utilTarget;
      }

      if (typeof vm.runtime.getSpriteTargetByName === 'function') {
        const found = vm.runtime.getSpriteTargetByName(choice);
        if (found) return found.sprite ? found.sprite.clones[0] : found;
      }

      for (const t of vm.runtime.targets) {
        if (t && !t.isStage && t.isOriginal && t.sprite && t.sprite.name === choice) {
          return t;
        }
      }
      return null;
    }

    // ═══════════════════════ MODO: SOY UN TONTO ═══════════════════════

    _noobFullRoom() {
      return (this._room || '') + (this._noobSubRoom || '');
    }

    _noobStateVarName(username) {
      const fullRoom = this._noobFullRoom();
      return fullRoom ? `__ac_${fullRoom}_${username}` : `__ac_${username}`;
    }

    _noobActiveOthers() {
      if (!this._connected) return [];
      const me = this._username;
      const others = this._users.filter(u => u && u !== me);
      if (!this._noobSubRoom) return others;
      return others.filter(u => {
        const raw = this.getVar({ NAME: this._noobStateVarName(u) });
        return Boolean(raw);
      });
    }

    // Lectura rápida con caché para que la cámara responda en el acto sin recorrer variables cada frame
    _readScratchVar(varName, target) {
      if (!varName) return null;
      const vm = Scratch.vm;
      if (!vm || !vm.runtime) return null;
      const cleanName = String(varName).trim();
      if (!cleanName) return null;

      const cacheKey = (target ? target.id : 'stage') + ':' + cleanName;
      let cached = this._varRefCache.get(cacheKey);
      if (cached && cached.name === cleanName) {
        const num = Number(cached.value);
        return Number.isFinite(num) ? num : 0;
      }

      if (target && target.variables) {
        for (const id of Object.keys(target.variables)) {
          const v = target.variables[id];
          if (v && v.name === cleanName) {
            this._varRefCache.set(cacheKey, v);
            const num = Number(v.value);
            return Number.isFinite(num) ? num : 0;
          }
        }
      }
      const stage = vm.runtime.getTargetForStage();
      if (stage && stage.variables) {
        for (const id of Object.keys(stage.variables)) {
          const v = stage.variables[id];
          if (v && v.name === cleanName) {
            this._varRefCache.set(cacheKey, v);
            const num = Number(v.value);
            return Number.isFinite(num) ? num : 0;
          }
        }
      }
      return null;
    }

    _parseSyncMode(modeStr) {
      const m = String(modeStr || 'todos').toLowerCase().trim();
      if (m === 'solo posición (x, y)' || m === 'solo posicion (x, y)' || m === 'posicion' || m === 'posición') {
        return { pos: true, dir: false, costume: false, size: false };
      }
      if (m === 'solo dirección' || m === 'solo direccion' || m === 'direccion' || m === 'dirección') {
        return { pos: false, dir: true, costume: false, size: false };
      }
      if (m === 'solo disfraz' || m === 'disfraz') {
        return { pos: false, dir: false, costume: true, size: false };
      }
      if (m === 'solo tamaño' || m === 'solo tamano' || m === 'tamano' || m === 'tamaño') {
        return { pos: false, dir: false, costume: false, size: true };
      }
      if (m === 'posición y dirección' || m === 'posicion y direccion') {
        return { pos: true, dir: true, costume: false, size: false };
      }
      if (m === 'posición y disfraz' || m === 'posicion y disfraz') {
        return { pos: true, dir: false, costume: true, size: false };
      }
      if (m === 'posición, dirección y disfraz' || m === 'posicion, direccion y disfraz') {
        return { pos: true, dir: true, costume: true, size: false };
      }
      return { pos: true, dir: true, costume: true, size: true };
    }

    noobJoinSubRoom({ ROOM }) {
      const clean = this._clean(ROOM).slice(0, 24);
      if (clean === this._noobSubRoom) return;
      this._noobSubRoom = clean;
      this._clearAllRemoteClones();
      this._stateHistory.clear();
      this._lastSeenRawState.clear();
    }

    noobLeaveSubRoom() {
      this.noobJoinSubRoom({ ROOM: '' });
    }

    noobGetCombinedRoom() {
      return this._noobFullRoom();
    }

    async noobQuickPlayNamed({ ROOM, NAME }) {
      this.noobJoinSubRoom({ ROOM });
      await this.connect({ SERVER: WS_BASE + '/' });
      await new Promise(r => setTimeout(r, 350));
      const custom = this._clean(NAME);
      if (custom) {
        this.noobSetCustomName({ NAME: custom });
      } else {
        this.noobSetAutoPlayerName();
      }
    }

    noobSetCustomName({ NAME }) {
      const clean = this._clean(NAME).slice(0, 20);
      if (!clean) return;
      let finalName = clean;
      let suffix = 2;
      while (this._users.includes(finalName) && finalName !== this._username) {
        finalName = clean.slice(0, 17) + '_' + suffix;
        suffix++;
      }
      this.setUsername({ NAME: finalName });
    }

    noobSetAutoPlayerName() {
      let n = 1;
      while (
        (this._users.includes('Player ' + n) || Boolean(this.getVar({ NAME: this._noobStateVarName('Player ' + n) }))) &&
        ('Player ' + n) !== this._username
      ) {
        n++;
      }
      this.setUsername({ NAME: 'Player ' + n });
    }

    noobSetPlayerNumber({ NUM }) {
      const n = Math.max(1, Math.floor(Number(NUM) || 1));
      this.setUsername({ NAME: 'Player ' + n });
    }

    noobMyPlayerNumber() {
      const match = /^Player\s*(\d+)$/i.exec(this._username);
      if (match) return Number(match[1]);
      const idx = this._users.indexOf(this._username);
      return idx !== -1 ? idx + 1 : 1;
    }

    noobEnableAutoClone({ SPRITE, SYNC }, util) {
      const sourceTarget = util?.target;
      if (!sourceTarget || sourceTarget.isStage) return;
      if (this._cloneOwnerMap.has(sourceTarget)) return;

      const sourceOriginal = sourceTarget.sprite ? sourceTarget.sprite.clones[0] : sourceTarget;
      const cloneHost = this._resolveOriginalTarget(SPRITE, sourceOriginal) || sourceOriginal;

      if (this._autoCloneTargetId && this._autoCloneTargetId !== cloneHost.id) {
        this._clearAllRemoteClones();
      }

      this._autoCloneSourceId = sourceOriginal.id;
      this._autoCloneTargetId = cloneHost.id;
      this._syncMask = this._parseSyncMode(SYNC);
      this._prevCamX = null;
      this._prevCamY = null;
    }

    noobSetCloneTargetSprite({ SPRITE }, util) {
      const utilTarget = util?.target;
      const fallback = this._autoCloneSourceId
        ? Scratch.vm?.runtime?.getTargetById(this._autoCloneSourceId)
        : utilTarget;
      const cloneHost = this._resolveOriginalTarget(SPRITE, fallback);
      if (!cloneHost) return;

      if (this._autoCloneTargetId !== cloneHost.id) {
        this._clearAllRemoteClones();
        this._autoCloneTargetId = cloneHost.id;
      }
    }

    noobSetSyncMode({ SYNC }) {
      this._syncMask = this._parseSyncMode(SYNC);
    }

    noobDisableAutoClone() {
      this._autoCloneSourceId = null;
      this._autoCloneTargetId = null;
      this._prevCamX = null;
      this._prevCamY = null;
      this._varRefCache.clear();
      this._clearAllRemoteClones();
      this._stateHistory.clear();
      this._lastSeenRawState.clear();
    }

    noobSetCameraVars({ CAMX, CAMY }) {
      this._camVarX = String(CAMX ?? '').trim();
      this._camVarY = String(CAMY ?? '').trim();
      this._varRefCache.clear();
      this._prevCamX = null;
      this._prevCamY = null;
    }

    noobSetPlayerPosVars({ PX, PY }) {
      this._playerVarX = String(PX ?? '').trim();
      this._playerVarY = String(PY ?? '').trim();
      this._varRefCache.clear();
    }

    noobClearCustomPosVars() {
      this._camVarX = '';
      this._camVarY = '';
      this._playerVarX = '';
      this._playerVarY = '';
      this._varRefCache.clear();
      this._prevCamX = null;
      this._prevCamY = null;
    }

    noobSetCloneDelay({ MS }) {
      const val = Number(MS);
      const next = Number.isFinite(val) && val > 0 ? Math.min(10000, val) : 0;
      if (next === 0) {
        this._cloneDelayMs = 0;
        this._stateHistory.clear();
        this._lastSeenRawState.clear();
        return;
      }
      this._cloneDelayMs = next;
    }

    noobGetCloneDelay() {
      return this._cloneDelayMs;
    }

    noobToggleCloneLabels({ STATE }) {
      this._showCloneLabels = String(STATE).toLowerCase() === 'activado';
      if (!this._showCloneLabels) {
        for (const [, clone] of this._remoteClones) {
          this._setTargetBubble(clone, '');
        }
      }
    }

    noobToggleChatBubbles({ STATE }) {
      this._showChatBubbles = String(STATE).toLowerCase() === 'activado';
    }

    noobColorByPlayer({ STEP }, util) {
      const target = util?.target;
      if (!target || target.isStage) return;
      if (this._cloneOwnerMap.has(target)) return;
      const num = this.noobMyPlayerNumber();
      const step = Number(STEP) || 0;
      const hue = ((num - 1) * step) % 200;
      try {
        target.setEffect('color', hue);
      } catch (_) {}
    }

    noobSpawnByPlayer({ DIST }, util) {
      const target = util?.target;
      if (!target || target.isStage) return;
      if (this._cloneOwnerMap.has(target)) return;
      const num = this.noobMyPlayerNumber();
      const step = Number(DIST) || 60;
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

    noobTouchingOtherPlayer(args, util) {
      return this.noobTouchedPlayerName(args, util) !== '';
    }

    noobTouchedPlayerName(args, util) {
      const target = util?.target;
      if (!target || target.isStage) return '';
      for (const [user, clone] of this._remoteClones.entries()) {
        if (clone === target) continue;
        try {
          const sameSprite = clone.sprite === target.sprite;
          const touching = sameSprite
            ? true
            : target.isTouchingObject(clone.sprite.name);
          if (touching) {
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
      if (this._cloneOwnerMap.has(target)) return;
      const state = this._getRemoteState(String(NAME).trim());
      if (state) {
        const camX = this._readScratchVar(this._camVarX, target) ?? 0;
        const camY = this._readScratchVar(this._camVarY, target) ?? 0;
        target.setXY(state.x - camX, state.y - camY);
      }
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

    _setTargetBubble(target, text) {
      const vm = Scratch.vm;
      if (!vm || !vm.runtime || !target) return;
      if (target._cloud32LastBubble === text) return;
      target._cloud32LastBubble = text;
      try {
        vm.runtime.emit('SAY', target, 'say', text);
      } catch (_) {}
    }

    _isolateRemoteClone(clone) {
      if (!clone || clone._cloud32Isolated) return;
      clone._cloud32Isolated = true;
      clone.startHats = () => [];
      clone.startGesture = () => {};
      clone.onGreenFlag = () => {};
      try {
        const vm = Scratch.vm;
        if (vm && vm.runtime) {
          vm.runtime.stopForTarget(clone);
        }
      } catch (_) {}
    }

    _parseRawState(username) {
      if (!username) return null;
      const raw = this.getVar({ NAME: this._noobStateVarName(username) });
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

    _getRemoteState(username, now = performance.now()) {
      const latest = this._parseRawState(username);
      if (!latest) return null;

      if (this._cloneDelayMs <= 0) {
        return latest;
      }

      let list = this._stateHistory.get(username);
      if (!list) {
        list = [];
        this._stateHistory.set(username, list);
      }

      const sig = `${latest.x}|${latest.y}|${latest.dir}|${latest.costume}|${latest.size}`;
      const prevSig = this._lastSeenRawState.get(username);
      if (sig !== prevSig) {
        this._lastSeenRawState.set(username, sig);
        list.push({ t: now, ...latest });
        if (list.length > MAX_HISTORY_PER_USER) {
          list.splice(0, list.length - MAX_HISTORY_PER_USER);
        }
      } else if (list.length === 0) {
        list.push({ t: now, ...latest });
      }

      const targetTime = now - this._cloneDelayMs;

      while (list.length > 1 && list[1].t <= targetTime) {
        list.shift();
      }

      if (list.length === 1) {
        return list[0];
      }

      for (let i = 0; i < list.length - 1; i++) {
        const a = list[i];
        const b = list[i + 1];
        if (targetTime >= a.t && targetTime <= b.t) {
          const span = Math.max(1, b.t - a.t);
          const alpha = Math.max(0, Math.min(1, (targetTime - a.t) / span));
          return {
            x: a.x + (b.x - a.x) * alpha,
            y: a.y + (b.y - a.y) * alpha,
            dir: a.dir,
            costume: a.costume,
            size: a.size + (b.size - a.size) * alpha
          };
        }
      }

      return targetTime < list[0].t ? list[0] : list[list.length - 1];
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
      if (!vm || !vm.runtime || !this._autoCloneSourceId) return;

      const sourceSprite = vm.runtime.getTargetById(this._autoCloneSourceId);
      if (!sourceSprite) {
        this._autoCloneSourceId = null;
        this._autoCloneTargetId = null;
        this._clearAllRemoteClones();
        return;
      }

      const cloneHost = (this._autoCloneTargetId && vm.runtime.getTargetById(this._autoCloneTargetId))
        || sourceSprite;

      const now = performance.now();

      const customPX = this._readScratchVar(this._playerVarX, sourceSprite);
      const customPY = this._readScratchVar(this._playerVarY, sourceSprite);
      const camX     = this._readScratchVar(this._camVarX, sourceSprite) ?? 0;
      const camY     = this._readScratchVar(this._camVarY, sourceSprite) ?? 0;

      // Desplazamiento instantáneo de cámara desde el frame anterior (evita lag en paredes)
      const deltaCamX = this._prevCamX === null ? 0 : (camX - this._prevCamX);
      const deltaCamY = this._prevCamY === null ? 0 : (camY - this._prevCamY);
      this._prevCamX = camX;
      this._prevCamY = camY;

      const sendX = customPX !== null ? customPX : (sourceSprite.x + camX);
      const sendY = customPY !== null ? customPY : (sourceSprite.y + camY);

      if (this._connected && this._username && (now - this._lastAutoSync >= 50)) {
        this._lastAutoSync = now;
        const payload = JSON.stringify({
          x: Math.round(sendX * 10) / 10,
          y: Math.round(sendY * 10) / 10,
          d: Math.round(sourceSprite.direction),
          c: sourceSprite.currentCostume + 1,
          s: Math.round(sourceSprite.size)
        });
        this.setVar({ NAME: this._noobStateVarName(this._username), VALUE: payload });
      }

      const activeOthers = this._noobActiveOthers();

      for (const [user, cloneTarget] of this._remoteClones.entries()) {
        if (
          user === this._username ||
          !activeOthers.includes(user) ||
          !vm.runtime.getTargetById(cloneTarget.id) ||
          cloneTarget.sprite !== cloneHost.sprite
        ) {
          try {
            this._setTargetBubble(cloneTarget, '');
            vm.runtime.disposeTarget(cloneTarget);
          } catch (_) {}
          this._remoteClones.delete(user);
          this._stateHistory.delete(user);
          this._lastSeenRawState.delete(user);
        }
      }

      const useDelay = this._cloneDelayMs > 0;
      const mask = this._syncMask;

      for (const user of activeOthers) {
        if (!user || user === this._username) continue;
        const state = this._getRemoteState(user, now);
        if (!state) continue;

        const screenTargetX = state.x - camX;
        const screenTargetY = state.y - camY;

        let clone = this._remoteClones.get(user);
        if (!clone) {
          try {
            clone = cloneHost.makeClone();
            if (!clone) continue;
            vm.runtime.addTarget(clone);
            this._isolateRemoteClone(clone);
            clone.setVisible(true);
            if (mask.pos) clone.setXY(screenTargetX, screenTargetY);
            this._remoteClones.set(user, clone);
            this._cloneOwnerMap.set(clone, user);
          } catch (e) {
            console.error('[Cloud32 AutoClone] Error creando clon:', e);
            continue;
          }
        } else {
          this._isolateRemoteClone(clone);
        }

        if (mask.pos) {
          if (useDelay) {
            clone.setXY(screenTargetX, screenTargetY);
          } else {
            // Aplicar deltaCam inmediatamente para que la cámara nunca arrastre los clones tarde
            const baseX = clone.x - deltaCamX;
            const baseY = clone.y - deltaCamY;
            const nextX = baseX + (screenTargetX - baseX) * 0.65;
            const nextY = baseY + (screenTargetY - baseY) * 0.65;
            clone.setXY(nextX, nextY);
          }
        }

        if (mask.dir) {
          clone.setDirection(state.dir);
        }

        if (mask.size) {
          clone.setSize(state.size);
        }

        if (mask.costume) {
          const targetIdx = Math.max(0, state.costume - 1);
          if (clone.currentCostume !== targetIdx && targetIdx < clone.sprite.costumes.length) {
            clone.setCostume(targetIdx);
          }
        }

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
      this._prevCamX = null;
      this._prevCamY = null;
      this._varRefCache.clear();
      this._clearAllRemoteClones();
      this._stateHistory.clear();
      this._lastSeenRawState.clear();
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
      this._stateHistory.clear();
      this._lastSeenRawState.clear();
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
      const next = this._clean(NAME).slice(0, 20);
      if (next === this._username) return;
      if (this._remoteClones.has(next)) {
        try {
          const old = this._remoteClones.get(next);
          this._setTargetBubble(old, '');
          if (Scratch.vm?.runtime) Scratch.vm.runtime.disposeTarget(old);
        } catch (_) {}
        this._remoteClones.delete(next);
      }
      this._username = next;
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
