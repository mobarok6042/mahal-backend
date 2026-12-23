import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  upload: vi.fn(),
  url: vi.fn(),
}));

vi.mock("cloudinary", () => ({
  v2: {
    config: mocks.config,
    uploader: { upload: mocks.upload },
    url: mocks.url,
  },
}));

const { createCloudinaryStorage, STORED_TRANSFORMATION } = await import("./images.js");

const config = { cloudName: "demo-cloud", apiKey: "test-key", apiSecret: "test-secret" };

describe("cloudinary image storage", () => {
  beforeEach(() => {
    mocks.config.mockReset();
    mocks.upload.mockReset();
    mocks.url.mockReset();
    mocks.url.mockImplementation((publicId: string) => `https://res.cloudinary.test/${publicId}`);
  });

  it("configures the SDK from the given settings", () => {
    createCloudinaryStorage(config);
    expect(mocks.config).toHaveBeenCalledWith(
      expect.objectContaining({ cloud_name: "demo-cloud", api_key: "test-key", api_secret: "test-secret", secure: true }),
    );
  });

  it("uploads into the given folder, resized and compressed, with metadata stripped", async () => {
    mocks.upload.mockResolvedValue({ public_id: "mahal/biz/abc123" });
    const storage = createCloudinaryStorage(config);

    const stored = await storage.uploadImage("data:image/png;base64,iVBORw0KGgo=", "mahal/biz/purchases");

    expect(mocks.upload).toHaveBeenCalledWith(
      "data:image/png;base64,iVBORw0KGgo=",
      expect.objectContaining({
        folder: "mahal/biz/purchases",
        resource_type: "image",
        transformation: STORED_TRANSFORMATION,
      }),
    );
    // Structured form: the Cloudinary SDK rejects a raw "c_limit,..." string as an unknown transformation.
    expect(STORED_TRANSFORMATION).toContainEqual({ crop: "limit", width: 1600 });
    expect(STORED_TRANSFORMATION).toContainEqual({ quality: "auto" });
    expect(STORED_TRANSFORMATION).toContainEqual({ flags: "strip_profile" });
    expect(stored).toEqual({ publicId: "mahal/biz/abc123", url: "https://res.cloudinary.test/mahal/biz/abc123" });
  });

  it("delivers in the best format and quality the browser supports", async () => {
    mocks.upload.mockResolvedValue({ public_id: "mahal/biz/abc123" });
    await createCloudinaryStorage(config).uploadImage("data:image/jpeg;base64,/9j/", "mahal/biz/purchases");
    expect(mocks.url).toHaveBeenCalledWith(
      "mahal/biz/abc123",
      expect.objectContaining({ secure: true, fetch_format: "auto", quality: "auto" }),
    );
  });
});
