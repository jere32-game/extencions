// Name: Chatytlive
// ID: Yt chat
// Description: conectate al chat de yt sin apikey ni nada por el estilo
// License: MIT
const SERVER_URL = 'wss://chatyt32.vercel.app/api/ws';

const ICON = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">' +
  '<rect x="1" y="1" width="38" height="38" rx="9" fill="#FF0000" stroke="#990000" stroke-width="1.5"/>' +
  '<polygon points="15,11 15,29 29,20" fill="#FFFFFF"/></svg>'
);

class YouTubeLiveChatExt {
  constructor() {
    this.ws = null;
    this.messageQueue = []; // The queue to prevent crashing
    this.queueInterval = null;
    this.reconnectTimeout = null;
    this.retries = 0;

    this.author = '';
    this.message = '';
    this.avatar = '';
    this.isMod = false;
    this.isOwner = false;

    this.connected = false;
    this.currentUrl = '';
    this.currentVideoId = '';
    this.manualDisconnect = false;
    this.status = '';

    this.manualMode = false;
    this.totalComments = 0;
    // IDs already received: after a reconnect the server resends recent messages
    this.seen = new Set();
  }

  getInfo() {
    const str = (defaultValue) => ({ type: Scratch.ArgumentType.STRING, defaultValue });
    const command = Scratch.BlockType.COMMAND;
    const reporter = Scratch.BlockType.REPORTER;
    return {
      id: 'ytlivechatws',
      name: 'YTLiveChat',
      color1: '#FF0000',
      color2: '#CC0000',
      menuIconURI: ICON,
      blockIconURI: ICON,
      blocks: [
        { opcode: 'connectWS', blockType: command, text: 'connect to [URL]', arguments: { URL: str(SERVER_URL) } },
        { opcode: 'startLive', blockType: command, text: 'listen to video ID [ID]', arguments: { ID: str('Live Video ID') } },
        { opcode: 'onNewComment', blockType: Scratch.BlockType.EVENT, text: 'when comment received', isEdgeActivated: false },
        { opcode: 'getCommentData', blockType: reporter, text: 'get comment [DATA]', arguments: { DATA: { type: Scratch.ArgumentType.STRING, menu: 'dataMenu' } } },
        { opcode: 'isConnected', blockType: Scratch.BlockType.BOOLEAN, text: 'connected to server?' },
        { opcode: 'disconnectWS', blockType: command, text: 'disconnect' },
        { opcode: 'setManualMode', blockType: command, text: 'comment-by-comment mode [STATE]', arguments: { STATE: { type: Scratch.ArgumentType.STRING, menu: 'stateMenu', defaultValue: 'enabled' } } },
        { opcode: 'nextComment', blockType: command, text: 'next comment' },
        { opcode: 'getTotalComments', blockType: reporter, text: 'total comments received' },
        { opcode: 'getPendingComments', blockType: reporter, text: 'pending comments' },
        { opcode: 'getStatus', blockType: reporter, text: 'chat status' }
      ],
      menus: {
        dataMenu: { acceptReporters: true, items: ['author', 'message', 'profile picture', 'is moderator', 'is creator'] },
        stateMenu: { acceptReporters: false, items: ['enabled', 'disabled'] }
      }
    };
  }

  connectWS(args) {
    let url = String(args.URL).trim();
    // Projects made with the old server keep working
    if (url.includes('ytchat.wisp.uno')) url = SERVER_URL;
    url = url.replace(/^http/, 'ws').replace(/(\.vercel\.app)\/?$/, '$1/api/ws');
    this.manualDisconnect = false;
    this.currentUrl = url;
    this.retries = 0;
    this._openConnection();
  }

  _openConnection() {
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
    }
    clearInterval(this.queueInterval);
    clearTimeout(this.reconnectTimeout);

    try {
      this.ws = new WebSocket(this.currentUrl);
    } catch (e) {
      this.ws = null;
      this.status = 'error: invalid server URL';
      return;
    }

    this.queueInterval = setInterval(() => {
      if (!this.manualMode) this._advanceComment();
    }, 50);

    this.ws.onopen = () => {
      this.connected = true;
      this.retries = 0;
      if (this.currentVideoId) this._sendStart();
    };

    this.ws.onmessage = (event) => {
      const payload = JSON.parse(event.data);
      if (payload.type === 'STATUS') {
        this.status = payload.status;
      } else if (payload.type === 'COMMENT') {
        const id = payload.data.id;
        if (this.seen.has(id)) return;
        this.seen.add(id);
        if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value);
        this.totalComments++;
        this.messageQueue.push(payload.data);
      }
    };

    this.ws.onclose = () => {
      this.connected = false;
      if (this.manualDisconnect) return;
      // Vercel closes every connection after 5 minutes: reconnect quickly,
      // and back off only if the server keeps failing.
      const delay = Math.min(500 * 2 ** this.retries++, 30000);
      this.reconnectTimeout = setTimeout(() => this._openConnection(), delay);
    };
  }

  _sendStart() {
    this.ws.send(JSON.stringify({ action: 'START', videoId: this.currentVideoId }));
  }

  _reset() {
    this.totalComments = 0;
    this.messageQueue = [];
    this.seen.clear();
    this.status = '';
  }

  startLive(args) {
    this.currentVideoId = String(args.ID).trim();
    this._reset();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this._sendStart();
  }

  disconnectWS() {
    this.manualDisconnect = true;
    this.currentVideoId = '';
    this._reset();
    clearTimeout(this.reconnectTimeout);
    clearInterval(this.queueInterval);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
  }

  setManualMode(args) {
    this.manualMode = args.STATE === 'enabled';
  }

  nextComment() {
    this._advanceComment();
  }

  _advanceComment() {
    if (this.messageQueue.length === 0) return;
    const payload = this.messageQueue.shift();
    this.author = payload.author;
    this.message = payload.message;
    this.avatar = payload.avatar;
    this.isMod = payload.isMod;
    this.isOwner = payload.isOwner;
    Scratch.vm.runtime.startHats('ytlivechatws_onNewComment');
  }

  getTotalComments() {
    return this.totalComments;
  }

  getPendingComments() {
    return this.messageQueue.length;
  }

  getStatus() {
    return this.status;
  }

  isConnected() {
    return this.connected;
  }

  getCommentData(args) {
    switch (args.DATA) {
      case 'author': return this.author;
      case 'message': return this.message;
      case 'profile picture': return this.avatar;
      case 'is moderator': return this.isMod;
      case 'is creator': return this.isOwner;
      default: return '';
    }
  }
}

Scratch.extensions.register(new YouTubeLiveChatExt());
