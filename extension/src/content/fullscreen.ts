/** Native cues remain visible when the browser promotes the video element alone. */
export class FullscreenCaptions {
  private tracks = new WeakMap<HTMLVideoElement, TextTrack>();
  private nativeVideo: HTMLVideoElement | null = null;
  private cue: VTTCue | null = null;
  show(text: string): void {
    const v = document.fullscreenElement;
    if (!(v instanceof HTMLVideoElement)) text = "";
    if (
      this.cue &&
      this.nativeVideo === v &&
      this.cue.text === text &&
      v instanceof HTMLVideoElement &&
      this.cue.startTime <= v.currentTime &&
      this.cue.endTime > v.currentTime
    ) {
      return;
    }
    if (this.nativeVideo) {
      const track = this.tracks.get(this.nativeVideo);
      if (track) {
        if (this.cue) track.removeCue(this.cue);
        track.mode = "disabled";
      }
      this.cue = null;
      this.nativeVideo = null;
    }
    if (!text || !(v instanceof HTMLVideoElement) || !Number.isFinite(v.currentTime)) return;
    const track = this.tracks.get(v) || v.addTextTrack("captions", "PreCue");
    this.tracks.set(v, track);
    this.nativeVideo = v;
    track.mode = "showing";
    this.cue = new VTTCue(Math.max(0, v.currentTime - 0.1), v.currentTime + 10, text);
    track.addCue(this.cue);
  }
}
