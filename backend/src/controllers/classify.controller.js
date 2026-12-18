/**
 * classify.controller.js
 *
 * Handles POST /api/v1/classify — receives a base64-encoded image from the
 * React frontend, validates format and size, performs YOLO26s ONNX classification
 * via the local classifier service, and returns the prediction to the client.
 *
 * Security & Reliability:
 *  - In-process ONNX inference replaces external Python microservice (no external port/socket dependency).
 *  - Model file location and server filesystem paths are never exposed.
 *  - File size and MIME type are strictly validated before inference.
 *  - Input and decoding errors are caught and returned with clean HTTP status codes.
 */

import { classifyWasteBuffer } from "../services/classifier.service.js";

// ── Constants ──────────────────────────────────────────────────────────────────
/** Maximum base64 string length ≈ 10 MB binary (base64 is ~4/3 overhead) */
const MAX_BASE64_LENGTH = 10 * 1024 * 1024 * (4 / 3) + 4; // ~13.7 M chars

/** Allowed image MIME types */
const ALLOWED_MIME_PREFIXES = ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/bmp"];

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Parse a data URL or raw base64 string.
 * Supports both "data:image/jpeg;base64,/9j/..." and raw base64 payloads.
 * Returns { mimeType, buffer } or throws an error with statusCode 422.
 */
function parseImageData(dataString) {
  if (typeof dataString !== "string" || !dataString.trim()) {
    throw Object.assign(new Error("Image data is required."), { statusCode: 400 });
  }

  const dataUriMatch = dataString.match(/^data:([^;]+);base64,(.+)$/s);
  if (dataUriMatch) {
    const mimeType = dataUriMatch[1].toLowerCase();
    const base64Data = dataUriMatch[2].trim();
    const buffer = Buffer.from(base64Data, "base64");
    return { mimeType, buffer };
  }

  // Fallback: If sent without data URI scheme, try decoding raw base64
  try {
    const buffer = Buffer.from(dataString.trim(), "base64");
    // Simple magic byte inspection for fallback MIME derivation
    let mimeType = "image/jpeg";
    if (buffer.length >= 8) {
      if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        mimeType = "image/png";
      } else if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) {
        mimeType = "image/webp";
      } else if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
        mimeType = "image/bmp";
      }
    }
    return { mimeType, buffer };
  } catch {
    throw Object.assign(new Error("Invalid image format. Expected a base64 encoded image or data URL."), {
      statusCode: 422,
    });
  }
}

// ── Controller ────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/classify
 *
 * Request body (JSON):
 *   { "image": "<base64 data URL>" }
 *
 * Response (JSON):
 *   {
 *     "success": true,
 *     "waste_type": "Plastic",
 *     "confidence": 92.45,
 *     "top_predictions": [
 *       { "class": "Plastic", "confidence": 92.45 },
 *       { "class": "Glass", "confidence": 4.12 },
 *       { "class": "Metal", "confidence": 1.83 }
 *     ]
 *   }
 */
export const classifyWasteImage = async (req, res, next) => {
  try {
    const { image } = req.body;

    // ── 1. Presence check ───────────────────────────────────────────────────
    if (!image || typeof image !== "string") {
      return res.status(400).json({
        success: false,
        message: "Request body must include an 'image' field containing a base64 data URL.",
      });
    }

    // ── 2. Size guard (before decoding) ────────────────────────────────────
    if (image.length > MAX_BASE64_LENGTH) {
      return res.status(413).json({
        success: false,
        message: "Image is too large. Maximum size is 10 MB.",
      });
    }

    // ── 3. Parse & validate image buffer ───────────────────────────────────
    let mimeType, imageBuffer;
    try {
      ({ mimeType, buffer: imageBuffer } = parseImageData(image));
    } catch (parseErr) {
      return res.status(parseErr.statusCode || 422).json({
        success: false,
        message: parseErr.message,
      });
    }

    if (!ALLOWED_MIME_PREFIXES.includes(mimeType)) {
      return res.status(422).json({
        success: false,
        message: `Unsupported image type '${mimeType}'. Accepted: JPEG, PNG, WebP, BMP.`,
      });
    }

    // Binary-size guard (after decoding)
    if (imageBuffer.byteLength > 10 * 1024 * 1024) {
      return res.status(413).json({
        success: false,
        message: "Image binary data exceeds 10 MB limit.",
      });
    }

    if (imageBuffer.byteLength === 0) {
      return res.status(400).json({
        success: false,
        message: "Provided image file is empty.",
      });
    }

    // ── 4. Execute Hybrid Waste Classification (ONNX + Gemini Fallback) ─────
    const classification = await classifyWasteBuffer(imageBuffer, { mimeType });

    // ── 5. Return prediction ───────────────────────────────────────────────
    return res.status(200).json(classification);
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) {
      return res.status(err.statusCode).json({
        success: false,
        message: err.message,
      });
    }

    console.error("[classifyWasteImage] Inference error:", err.message);
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to classify image.",
    });
  }
};
