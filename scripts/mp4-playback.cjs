// Runs inside the renderer. Wait for both the seek and actual resumed playback.
async function checkMp4Playback(url) {
  const video = document.createElement("video");
  video.muted = true;
  const wait = (event) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Playback timeout: " + event)), 5000);
    video["on" + event] = () => { clearTimeout(timer); resolve(); };
    video.onerror = () => { clearTimeout(timer); reject(new Error("Playback failed: " + video.error?.message)); };
  });
  try {
    const loaded = wait("loadeddata");
    video.src = url;
    video.load();
    await loaded;
    if (!video.videoWidth || !video.videoHeight || !Number.isFinite(video.duration) || video.duration <= 0) {
      throw new Error("Missing MP4 video track or duration");
    }
    const positions = [];
    for (const fraction of [0.1, 0.9, 0.5, 0.1]) {
      const target = video.duration * fraction;
      const seeked = wait("seeked");
      video.currentTime = target;
      await seeked;
      if (Math.abs(video.currentTime - target) > 0.1) throw new Error("Incorrect MP4 seek position");
      positions.push(video.currentTime.toFixed(3));
      await video.play();
      const end = performance.now() + 3000;
      while (video.currentTime <= target + 0.04 && performance.now() < end) {
        await new Promise(done => setTimeout(done, 20));
      }
      video.pause();
      if (video.currentTime <= target + 0.04) throw new Error("MP4 playback stalled after seek");
    }
    return { width: video.videoWidth, height: video.videoHeight, duration: video.duration, positions };
  } finally {
    video.pause();
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}
module.exports = checkMp4Playback;
