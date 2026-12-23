import { v2 as cloudinary } from "cloudinary";

export type StoredImage = {
  /** Browser-ready address: WebP or AVIF when supported, automatic quality. */
  url: string;
  /** Cloudinary identifier, kept so the image can be replaced or removed later. */
  publicId: string;
};

/** Where uploaded images are kept. Routes depend on this interface so tests can use a fake. */
export type ImageStorage = {
  uploadImage(dataUrl: string, folder: string): Promise<StoredImage>;
};

export type CloudinaryConfig = {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
};

/** Longest side kept for product and purchase photos, in pixels. */
export const MAX_IMAGE_WIDTH = 1600;

/**
 * Applied when the image is stored: resize down to MAX_IMAGE_WIDTH (never up),
 * automatic compression, and removal of metadata such as camera GPS coordinates.
 */
export const STORED_TRANSFORMATION = [
  { crop: "limit", width: MAX_IMAGE_WIDTH },
  { quality: "auto" },
  { flags: "strip_profile" },
];

/** Delivery address for a stored image: the browser gets the best format it supports. */
export function deliveryUrl(publicId: string): string {
  return cloudinary.url(publicId, {
    secure: true,
    fetch_format: "auto",
    quality: "auto",
    crop: "limit",
    width: MAX_IMAGE_WIDTH,
  });
}

export function createCloudinaryStorage(config: CloudinaryConfig): ImageStorage {
  cloudinary.config({
    cloud_name: config.cloudName,
    api_key: config.apiKey,
    api_secret: config.apiSecret,
    secure: true,
  });

  return {
    async uploadImage(dataUrl, folder) {
      const result = await cloudinary.uploader.upload(dataUrl, {
        folder,
        resource_type: "image",
        transformation: STORED_TRANSFORMATION,
      });
      return { publicId: result.public_id, url: deliveryUrl(result.public_id) };
    },
  };
}
