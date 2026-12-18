/**
 * classifier.service.js
 *
 * Waste classification service powered by YOLO26s Classification ONNX model.
 * Performs in-process inference using onnxruntime-node and sharp.
 *
 * Model specifications:
 *  - Architecture: YOLO26s Classification (trained on RealWaste dataset)
 *  - Input tensor: 'images', shape [1, 3, 224, 224], dtype float32, normalized to [0, 1]
 *  - Output tensor: 'output0', shape [1, 9] (Softmax probabilities)
 *  - Classes (9 categories):
 *      0: Cardboard
 *      1: Food Organics
 *      2: Glass
 *      3: Metal
 *      4: Miscellaneous Trash
 *      5: Paper
 *      6: Plastic
 *      7: Textile Trash
 *      8: Vegetation
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import sharp from "sharp";
import ort from "onnxruntime-node";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── Configuration & Constants ──────────────────────────────────────────────────
export const WASTE_CLASSES = Object.freeze([
  "Cardboard",
  "Food Organics",
  "Glass",
  "Metal",
  "Miscellaneous Trash",
  "Paper",
  "Plastic",
  "Textile Trash",
  "Vegetation",
]);

const DEFAULT_MODEL_PATH = path.resolve(__dirname, "../../models/TrashTrack_cls_best.onnx");
const MODEL_PATH = process.env.MODEL_PATH || DEFAULT_MODEL_PATH;

const INPUT_WIDTH = 224;
const INPUT_HEIGHT = 224;
const CHANNELS = 3;
const ONNX_CONFIDENCE_THRESHOLD = 0.80;
const NO_WASTE_CATEGORY = "No Waste Detected";
const GEMINI_MODEL = "gemini-3.5-flash";
const GEMINI_TIMEOUT_MS = 30000;

const ALLOWED_GEMINI_CATEGORIES = Object.freeze([...WASTE_CLASSES, NO_WASTE_CATEGORY]);

const GEMINI_WASTE_PROMPT =
  `Identify the main waste item in this image and classify it into strictly ONE of these exact categories: Cardboard, Food Organics, Glass, Metal, Miscellaneous Trash, Paper, Plastic, Textile Trash, Vegetation. If there is no waste item (e.g. only a person, empty room, wall, furniture), return 'No Waste Detected'. Return JSON only: {"category": "...", "confidence": 0.92}`;

// ── Session Singleton ─────────────────────────────────────────────────────────
let inferenceSession = null;
let sessionLoadingPromise = null;

/**
 * Get or initialize the ONNX inference session.
 * Uses a promise lock to prevent race conditions during concurrent initialization.
 */
export async function getInferenceSession() {
  if (inferenceSession) {
    return inferenceSession;
  }

  if (sessionLoadingPromise) {
    return sessionLoadingPromise;
  }

  sessionLoadingPromise = (async () => {
    if (!fs.existsSync(MODEL_PATH)) {
      const err = new Error("Waste classification model file not found on backend server.");
      err.statusCode = 503;
      console.error(`[ClassifierService] Missing model file at configured path: ${MODEL_PATH}`);
      throw err;
    }

    try {
      console.log(`[ClassifierService] Loading YOLO26s ONNX model from: ${MODEL_PATH}`);
      // Disable telemetry and optimize CPU execution
      ort.env.telemetry = false;
      const session = await ort.InferenceSession.create(MODEL_PATH, {
        executionProviders: ["cpu"],
        graphOptimizationLevel: "all",
      });

      console.log("[ClassifierService] YOLO26s ONNX model loaded successfully! ✅");
      inferenceSession = session;
      return session;
    } catch (loadErr) {
      console.error("[ClassifierService] Failed to load ONNX model:", loadErr.message);
      const err = new Error("Failed to initialize waste classification model.");
      err.statusCode = 503;
      throw err;
    } finally {
      sessionLoadingPromise = null;
    }
  })();

  return sessionLoadingPromise;
}

/**
 * Preprocess raw image buffer for YOLO26s classification:
 *  1. Apply EXIF orientation so smartphone photos are upright
 *  2. Center-crop to a square min(width, height) and resize to 224x224 (no stretching)
 *  3. Force 3-channel RGB and strip any alpha channel
 *  4. Convert planar NCHW: shape [1, 3, 224, 224]
 *  5. Normalize pixel values from [0, 255] to [0.0, 1.0] (float32)
 *
 * @param {Buffer} imageBuffer - Raw image buffer (JPEG, PNG, WebP, etc.)
 * @returns {Promise<ort.Tensor>}
 */
export async function preprocessImage(imageBuffer) {
  let rawBuffer;
  try {
    const { data: orientedRaw, info } = await sharp(imageBuffer)
      .rotate()
      .toColourspace("srgb")
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    if (info.channels !== CHANNELS) {
      throw new Error(`Expected ${CHANNELS} RGB channels, got ${info.channels}.`);
    }

    const cropSize = Math.min(info.width, info.height);
    const left = Math.floor((info.width - cropSize) / 2);
    const top = Math.floor((info.height - cropSize) / 2);

    const result = await sharp(orientedRaw, {
      raw: { width: info.width, height: info.height, channels: info.channels },
    })
      .extract({ left, top, width: cropSize, height: cropSize })
      .resize(INPUT_WIDTH, INPUT_HEIGHT, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });

    rawBuffer = result.data;
  } catch (imgErr) {
    const err = new Error("Invalid or unprocessable image file.");
    err.statusCode = 422;
    err.details = imgErr.message;
    throw err;
  }

  const area = INPUT_WIDTH * INPUT_HEIGHT;
  const float32Data = new Float32Array(CHANNELS * area);

  // Reorder interleaved HWC [R, G, B, R, G, B, ...] into planar CHW [RRR..., GGG..., BBB...]
  // and normalize each pixel to [0.0, 1.0]
  for (let i = 0; i < area; i++) {
    const offset = i * 3;
    float32Data[i] = rawBuffer[offset] / 255.0;             // Channel 0: Red
    float32Data[area + i] = rawBuffer[offset + 1] / 255.0;     // Channel 1: Green
    float32Data[2 * area + i] = rawBuffer[offset + 2] / 255.0; // Channel 2: Blue
  }

  return new ort.Tensor("float32", float32Data, [1, CHANNELS, INPUT_HEIGHT, INPUT_WIDTH]);
}

function resolveImageMimeType(imageBuffer, providedMimeType) {
  if (typeof providedMimeType === "string" && providedMimeType.startsWith("image/")) {
    return providedMimeType.toLowerCase();
  }
  if (imageBuffer.length >= 8) {
    if (
      imageBuffer[0] === 0x89 &&
      imageBuffer[1] === 0x50 &&
      imageBuffer[2] === 0x4e &&
      imageBuffer[3] === 0x47
    ) {
      return "image/png";
    }
    if (
      imageBuffer[0] === 0x52 &&
      imageBuffer[1] === 0x49 &&
      imageBuffer[2] === 0x46 &&
      imageBuffer[3] === 0x46
    ) {
      return "image/webp";
    }
    if (imageBuffer[0] === 0x42 && imageBuffer[1] === 0x4d) {
      return "image/bmp";
    }
  }
  return "image/jpeg";
}

function parseGeminiClassification(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    throw new Error("Empty Gemini response.");
  }

  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const parsed = JSON.parse(cleaned);
  const rawCategory = typeof parsed?.category === "string" ? parsed.category.trim() : "";
  const matchedCategory = ALLOWED_GEMINI_CATEGORIES.find(
    (c) => c.toLowerCase() === rawCategory.toLowerCase()
  );

  if (!matchedCategory) {
    throw new Error(`Unexpected Gemini category: "${rawCategory}"`);
  }

  let confidence = Number(parsed?.confidence);
  if (!Number.isFinite(confidence)) {
    throw new Error("Missing or invalid Gemini confidence value.");
  }
  if (confidence > 0 && confidence <= 1) {
    confidence *= 100;
  }
  confidence = Number(Math.max(0, Math.min(100, confidence)).toFixed(2));

  return { category: matchedCategory, confidence };
}

async function classifyWithGemini(imageBuffer, mimeType, apiKey) {
  // Key goes in the query string — most reliable across all Gemini API versions
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`;

  console.log(`[ClassifierService] Calling Gemini Vision (${GEMINI_MODEL}) for classification…`);

  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: GEMINI_WASTE_PROMPT },
              {
                inline_data: {
                  mime_type: mimeType,
                  data: imageBuffer.toString("base64"),
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });
  } catch (networkErr) {
    throw new Error(`Gemini network/timeout error: ${networkErr.message}`);
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(
      `Gemini API HTTP ${response.status}: ${errText.slice(0, 400) || "(no body)"}`
    );
  }

  const payload = await response.json();
  const rawText = payload?.candidates?.[0]?.content?.parts
    ?.map((part) => part?.text)
    .filter(Boolean)
    .join("");

  console.log("[ClassifierService] Gemini raw response text:", rawText);

  return parseGeminiClassification(rawText);
}

/**
 * Run local TrashTrack_cls_best.onnx inference on an image buffer.
 */
async function classifyWithOnnx(imageBuffer) {
  const session = await getInferenceSession();
  const inputTensor = await preprocessImage(imageBuffer);

  const inputName = session.inputNames[0] || "images";
  const outputName = session.outputNames[0] || "output0";

  let results;
  try {
    results = await session.run({ [inputName]: inputTensor });
  } catch (runErr) {
    console.error("[ClassifierService] Inference error:", runErr.message);
    const err = new Error("Failed to execute waste classification inference.");
    err.statusCode = 500;
    throw err;
  }

  const outputTensor = results[outputName];
  if (!outputTensor || !outputTensor.data) {
    const err = new Error("Model inference produced an invalid output tensor.");
    err.statusCode = 502;
    throw err;
  }

  // TrashTrack_cls_best.onnx (YOLO26s-cls) already outputs Softmax probabilities (sum ≈ 1.0).
  const probs = Array.from(outputTensor.data);

  // Map to classes and sort descending by raw probability
  const predictions = probs
    .map((prob, idx) => ({
      class: WASTE_CLASSES[idx] || `Class ${idx}`,
      prob,
      confidence: Number((prob * 100).toFixed(2)),
    }))
    .sort((a, b) => b.prob - a.prob);

  const topPrediction = predictions[0];
  const top3 = predictions.slice(0, 3).map(({ class: cls, confidence }) => ({
    class: cls,
    confidence,
  }));

  return {
    success: true,
    category: topPrediction.class,
    waste_type: topPrediction.class,
    confidence: topPrediction.confidence,
    isWaste: true,
    source: "onnx-fallback",
    ...(topPrediction.prob < ONNX_CONFIDENCE_THRESHOLD ? { lowConfidence: true } : {}),
    top_predictions: top3,
  };
}

/**
 * Perform hybrid waste classification (Gemini Vision primary, local ONNX fallback):
 *  1. If GEMINI_API_KEY is configured, classify with Gemini 2.5 Flash first.
 *  2. If the key is missing or Gemini fails, fall back to local TrashTrack_cls_best.onnx.
 *
 * @param {Buffer} imageBuffer - Raw image binary buffer
 * @param {{ mimeType?: string }} [options]
 */
export async function classifyWasteBuffer(imageBuffer, options = {}) {
  if (!imageBuffer || !Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    const err = new Error("Empty or invalid image buffer provided.");
    err.statusCode = 400;
    throw err;
  }

  const geminiApiKey = process.env.GEMINI_API_KEY?.trim();

  // ── Diagnostic: show whether Gemini is wired up ──────────────────────────────
  console.log(
    `[ClassifierService] GEMINI_API_KEY loaded: ${Boolean(geminiApiKey)} | length: ${geminiApiKey?.length ?? 0}`
  );

  if (geminiApiKey) {
    try {
      const mimeType = resolveImageMimeType(imageBuffer, options?.mimeType);
      const geminiResult = await classifyWithGemini(imageBuffer, mimeType, geminiApiKey);
      const isWaste = geminiResult.category !== NO_WASTE_CATEGORY;

      console.log(
        `[ClassifierService] ✅ Result source: gemini | category: ${geminiResult.category} | confidence: ${geminiResult.confidence}`
      );

      return {
        success: true,
        category: geminiResult.category,
        waste_type: geminiResult.category,
        confidence: geminiResult.confidence,
        isWaste,
        source: "gemini",
        top_predictions: isWaste
          ? [{ class: geminiResult.category, confidence: geminiResult.confidence }]
          : [],
      };
    } catch (geminiErr) {
      console.warn(
        `[ClassifierService] ⚠️  Gemini failed — ${geminiErr.message} — falling back to local ONNX model.`
      );
    }
  } else {
    console.log("[ClassifierService] GEMINI_API_KEY not set — using local ONNX model directly.");
  }

  const onnxResult = await classifyWithOnnx(imageBuffer);
  console.log(
    `[ClassifierService] ✅ Result source: ${onnxResult.source} | category: ${onnxResult.category} | confidence: ${onnxResult.confidence}`
  );
  return onnxResult;
}
