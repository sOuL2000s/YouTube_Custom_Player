// A stand-in for YouTube's IFrame API so the end-to-end tests run offline and deterministically.
// It behaves like the real player as far as the app can tell: states, events, a clock that really advances.
(function () {
  const UNSTARTED = -1, ENDED = 0, PLAYING = 1, PAUSED = 2, BUFFERING = 3, CUED = 5;
  const DURATION = window.__STUB_DURATION || 40;
  class Player {
    constructor(id, opts) {
      this.opts = opts; this.events = opts.events || {};
      this.host = document.getElementById(id);
      this.box = document.createElement('div');
      this.box.id = 'fakeYT'; this.box.style.cssText = 'width:100%;height:100%;background:#123;color:#fff;font:12px monospace';
      this.host.replaceWith(this.box);
      this.state = UNSTARTED; this.vid = null; this.pos = 0; this.since = 0; this.rate = 1; this.vol = 100; this.muted = false;
      this.log = []; this.blockAutoplay = false;
      window.__yt = this;
      setTimeout(() => this.events.onReady && this.events.onReady({ target: this }), 20);
      setInterval(() => this._frame(), 100);
    }
    _set(s) { if (this.state === s) return; this.state = s; this.log.push([Date.now(), s, +this.getCurrentTime().toFixed(2)]); this.events.onStateChange && this.events.onStateChange({ data: s, target: this }); }
    _frame() {
      if (this.state === PLAYING && this.getCurrentTime() >= DURATION) { this.pos = DURATION; this._set(ENDED); }
      this.box.textContent = `${this.vid} state=${this.state} t=${this.getCurrentTime().toFixed(1)} rate=${this.rate}`;
    }
    _go(vid, start, autoplay) {
      this.vid = vid; this.pos = start || 0; this._set(UNSTARTED);
      setTimeout(() => {
        if (this.vid !== vid) return;
        this._set(BUFFERING);
        setTimeout(() => {
          if (this.vid !== vid) return;
          if (autoplay && !this.blockAutoplay) { this.since = Date.now(); this._set(PLAYING); }
          else this._set(autoplay ? PAUSED : CUED);
        }, 250);
      }, 30);
    }
    loadVideoById(a) { a = typeof a === 'string' ? { videoId: a } : a; this._go(a.videoId, a.startSeconds, true); }
    cueVideoById(a) { a = typeof a === 'string' ? { videoId: a } : a; this._go(a.videoId, a.startSeconds, false); }
    playVideo() { if (this.blockAutoplay) return; if (this.state === ENDED) this.pos = 0; if (this.state !== PLAYING) { this.since = Date.now(); this._set(PLAYING); } }
    pauseVideo() { if (this.state === PLAYING || this.state === BUFFERING) { this.pos = this.getCurrentTime(); this._set(PAUSED); } }
    seekTo(t) {
      const was = this.state === PLAYING;
      this.pos = Math.max(0, Math.min(DURATION, t)); this.since = Date.now();
      if (was) { this._set(BUFFERING); setTimeout(() => { if (this.state === BUFFERING) { this.since = Date.now(); this._set(PLAYING); } }, 200); }
    }
    getCurrentTime() { return this.state === PLAYING ? Math.min(DURATION, this.pos + (Date.now() - this.since) / 1000 * this.rate) : this.pos; }
    getDuration() { return this.vid ? DURATION : 0; }
    getPlayerState() { return this.state; }
    getVideoData() { return { video_id: this.vid, title: 'Fake ' + this.vid, author: 'Fake Channel', isLive: false }; }
    getVolume() { return this.vol; } setVolume(v) { this.vol = v; } isMuted() { return this.muted; } mute() { this.muted = true; } unMute() { this.muted = false; }
    setPlaybackRate(r) { this.pos = this.getCurrentTime(); this.since = Date.now(); this.rate = r; this.events.onPlaybackRateChange && this.events.onPlaybackRateChange({ data: r }); }
    getPlaybackRate() { return this.rate; }
    getAvailablePlaybackRates() { return [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]; }
    getPlaylist() { return []; } getPlaylistIndex() { return 0; } setShuffle() {} setLoop() {}
  }
  window.YT = { Player, PlayerState: { UNSTARTED, ENDED, PLAYING, PAUSED, BUFFERING, CUED } };
  setTimeout(() => window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady(), 10);
})();
