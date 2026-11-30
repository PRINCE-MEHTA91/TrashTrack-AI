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
const NUM_CLASSES = WASTE_CLASSES.length;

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
 *  1. Resize to 224x224 (fit: 'fill' to match training resize)
 *  2. Remove alpha channel (3-channel RGB)
 *  3. Convert planar NCHW: shape [1, 3, 224, 224]
 *  4. Normalize pixel values from [0, 255] to [0.0, 1.0] (float32)
 *
 * @param {Buffer} imageBuffer - Raw image buffer (JPEG, PNG, WebP, etc.)
 * @returns {Promise<ort.Tensor>}
 */
export async function preprocessImage(imageBuffer) {
  let rawBuffer;
  try {
    const result = await sharp(imageBuffer)
      .resize(INPUT_WIDTH, INPUT_HEIGHT, { fit: "fill" })
      .removeAlpha()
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

/**
 * Perform inference on an image buffer and return classified waste type with top predictions.
 *
 * @param {Buffer} imageBuffer - Raw image binary buffer
 * @returns {Promise<{ success: boolean, waste_type: string, confidence: number, top_predictions: Array<{ class: string, confidence: number }> }>}
 */
export async function classifyWasteBuffer(imageBuffer) {
  if (!imageBuffer || !Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    const err = new Error("Empty or invalid image buffer provided.");
    err.statusCode = 400;
    throw err;
  }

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

  let probs = Array.from(outputTensor.data);

  // Fallback Softmax if model output does not sum to 1.0 or contains negative values
  const sum = probs.reduce((acc, v) => acc + v, 0);
  const hasNegative = probs.some((v) => v < 0);
  if (Math.abs(sum - 1.0) > 0.05 || hasNegative) {
    const maxVal = Math.max(...probs);
    const expVals = probs.map((v) => Math.exp(v - maxVal));
    const expSum = expVals.reduce((acc, v) => acc + v, 0);
    probs = expVals.map((v) => (expSum > 0 ? v / expSum : 0));
  }

  // Map to classes and sort descending by confidence percentage
  const predictions = probs.map((prob, idx) => ({
    class: WASTE_CLASSES[idx] || `Class ${idx}`,
    confidence: Number((prob * 100).toFixed(2)),
  }));

  predictions.sort((a, b) => b.confidence - a.confidence);

  const topPrediction = predictions[0];
  const top3 = predictions.slice(0, 3);

  return {
    success: true,
    waste_type: topPrediction.class,
    confidence: topPrediction.confidence,
    top_predictions: top3,
  };
}
