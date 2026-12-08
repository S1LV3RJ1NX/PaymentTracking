import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { maybeCompressImage } from "../compressImage";

const MAX_BYTES = 4_500_000;

function fileOfSize(name: string, type: string, size: number): File {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

const canvases: { width: number; height: number; drawImage: ReturnType<typeof vi.fn> }[] = [];
const convertToBlob = vi.fn();
const close = vi.fn();
let bitmapSize = { width: 0, height: 0 };

beforeEach(() => {
  canvases.length = 0;
  convertToBlob.mockReset().mockResolvedValue(new Blob(["jpeg-bytes"], { type: "image/jpeg" }));
  close.mockReset();
  bitmapSize = { width: 4000, height: 3000 };

  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ ...bitmapSize, close })),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      drawImage = vi.fn();
      constructor(
        public width: number,
        public height: number,
      ) {
        canvases.push(this);
      }
      getContext() {
        return { drawImage: this.drawImage };
      }
      convertToBlob = convertToBlob;
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("maybeCompressImage", () => {
  it("returns non-image files unchanged, however large", async () => {
    const pdf = fileOfSize("statement.pdf", "application/pdf", 20_000_000);

    await expect(maybeCompressImage(pdf)).resolves.toBe(pdf);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("returns images at or under the 4.5 MB threshold unchanged", async () => {
    const small = fileOfSize("photo.png", "image/png", MAX_BYTES);

    await expect(maybeCompressImage(small)).resolves.toBe(small);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("caps the longest edge at 2560px and re-encodes as JPEG @ 0.8", async () => {
    const big = fileOfSize("scan.PNG", "image/png", 9_000_000);

    const out = await maybeCompressImage(big);

    expect(createImageBitmap).toHaveBeenCalledWith(big);
    expect(canvases).toHaveLength(1);
    expect(canvases[0]).toMatchObject({ width: 2560, height: 1920 });
    expect(canvases[0]!.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 2560, 1920);
    expect(close).toHaveBeenCalled();
    expect(convertToBlob).toHaveBeenCalledWith({ type: "image/jpeg", quality: 0.8 });
    expect(out).toBeInstanceOf(File);
    expect(out.name).toBe("scan.jpg");
    expect(out.type).toBe("image/jpeg");
  });

  it("scales portrait images by their height", async () => {
    bitmapSize = { width: 3000, height: 6000 };

    await maybeCompressImage(fileOfSize("tall.webp", "image/webp", 5_000_000));

    expect(canvases[0]).toMatchObject({ width: 1280, height: 2560 });
  });

  it("scales by byte ratio when dimensions are already within the cap", async () => {
    bitmapSize = { width: 2000, height: 1000 };

    await maybeCompressImage(fileOfSize("dense.png", "image/png", 18_000_000));

    // sqrt(4.5MB / 18MB) = 0.5
    expect(canvases[0]).toMatchObject({ width: 1000, height: 500 });
  });

  it("keeps an extensionless name but still outputs JPEG", async () => {
    const out = await maybeCompressImage(fileOfSize("screenshot", "image/png", 6_000_000));

    expect(out.name).toBe("screenshot");
    expect(out.type).toBe("image/jpeg");
  });

  it("rejects when the browser cannot decode the image", async () => {
    vi.mocked(createImageBitmap).mockRejectedValueOnce(new Error("decode failed"));

    await expect(
      maybeCompressImage(fileOfSize("photo.heic", "image/heic", 6_000_000)),
    ).rejects.toThrow("decode failed");
  });
});
