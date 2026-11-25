module.exports = desktopCapturer => {
  const getSources = desktopCapturer.getSources;

  desktopCapturer.getSources = function(options) {
    const size = options?.thumbnailSize;
    if (options?.fetchWindowIcons === true && Number.isFinite(size?.width) && Number.isFinite(size?.height) && size.width > 0 && size.height > 0) {
      const scale = Math.min(1, 480 / size.width, 270 / size.height);
      if (scale < 1) {
        return getSources.call(this, {
          ...options,
          thumbnailSize: {
            width: Math.max(1, Math.floor(size.width * scale)),
            height: Math.max(1, Math.floor(size.height * scale))
          }
        });
      }
    }

    return getSources.call(this, options);
  };
};
