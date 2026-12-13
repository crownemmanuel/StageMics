// Character photos are made small in the browser before they are sent: a 512 px square JPEG and a 64 px
// thumbnail, so a 12 MP phone photo never crosses the Wi-Fi. Used by Build → Characters and the cast photos
// phone page (/photos).

/**
 * Decode an image file the right way up. An <img> applies the EXIF orientation (a phone's portrait photo is
 * stored sideways with a "rotate" tag) in every current browser; createImageBitmap did not on older Safari.
 */
async function decodeUpright(file: Blob): Promise<{ src: CanvasImageSource; w: number; h: number; done: () => void }> {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.style.imageOrientation = "from-image";
  img.src = url;
  try {
    await img.decode();
  } catch {
    URL.revokeObjectURL(url);
    throw new Error("That file is not a picture this browser can open (try a JPEG or PNG)");
  }
  return { src: img, w: img.naturalWidth, h: img.naturalHeight, done: () => URL.revokeObjectURL(url) };
}

/**
 * Square crops of a photo as JPEG data URLs, one per size. Landscape: the middle. Portrait: nearer the top,
 * where the face is in a head-and-shoulders shot.
 */
export async function squareJpegs(file: Blob, sizes: { size: number; quality: number }[]): Promise<string[]> {
  const { src, w, h, done } = await decodeUpright(file);
  try {
    const s = Math.min(w, h);
    const sx = (w - s) / 2;
    const sy = h > w ? (h - s) * 0.3 : (h - s) / 2;
    return sizes.map(({ size, quality }) => {
      const c = document.createElement("canvas");
      c.width = c.height = size;
      const g = c.getContext("2d")!;
      g.imageSmoothingQuality = "high";
      g.drawImage(src, sx, sy, s, s, 0, 0, size, size);
      return c.toDataURL("image/jpeg", quality);
    });
  } finally {
    done();
  }
}

/** The photo (512 px) and its thumbnail (64 px) as POST /api/photo/<id> and /api/castphotos/<id> take them. */
export async function characterPhoto(file: Blob): Promise<{ data: string; thumb: string }> {
  const [data, thumb] = await squareJpegs(file, [
    { size: 512, quality: 0.85 },
    { size: 64, quality: 0.7 },
  ]);
  return { data, thumb };
}
