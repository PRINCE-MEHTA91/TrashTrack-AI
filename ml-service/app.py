from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.middleware.cors import CORSMiddleware
import onnxruntime as ort
from PIL import Image, UnidentifiedImageError
import numpy as np
import io
from pathlib import Path

app = FastAPI(title="TrashTrack AI ML Service (YOLO26s ONNX)")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

MODEL_PATH = Path(__file__).parent / "models" / "TrashTrack_cls_best.onnx"

classes = [
    "Cardboard",
    "Food Organics",
    "Glass",
    "Metal",
    "Miscellaneous Trash",
    "Paper",
    "Plastic",
    "Textile Trash",
    "Vegetation"
]

if not MODEL_PATH.exists():
    raise RuntimeError(f"Model file not found at {MODEL_PATH}")

session = ort.InferenceSession(str(MODEL_PATH), providers=["CPUExecutionProvider"])
input_name = session.get_inputs()[0].name
output_name = session.get_outputs()[0].name

@app.get("/")
def root():
    return {
        "service": "TrashTrack AI ML Service",
        "model": "YOLO26s ONNX (TrashTrack_cls_best.onnx)",
        "classes": 9,
        "model_loaded": session is not None,
        "endpoints": {
            "health": "GET /health",
            "predict": "POST /predict (multipart/form-data, field: 'file')"
        }
    }

@app.get("/health")
def health():
    return {"status": "running", "model_loaded": session is not None, "model": "TrashTrack_cls_best.onnx"}

@app.post("/predict")
async def predict(file: UploadFile = File(...)):
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(400, "Please upload a valid image")

    contents = await file.read()

    if len(contents) > 10 * 1024 * 1024:
        raise HTTPException(413, "Image must be under 10 MB")

    try:
        image = Image.open(io.BytesIO(contents)).convert("RGB")
    except (UnidentifiedImageError, OSError):
        raise HTTPException(400, "Invalid image file")

    image = image.resize((224, 224))

    image_array = np.array(image, dtype=np.float32) / 255.0
    image_array = np.transpose(image_array, (2, 0, 1))  # HWC -> CHW
    image_array = np.expand_dims(image_array, axis=0)   # (1, 3, 224, 224)

    outputs = session.run([output_name], {input_name: image_array})
    predictions = outputs[0][0]

    top_indices = np.argsort(predictions)[::-1][:3]

    return {
        "success": True,
        "waste_type": classes[int(top_indices[0])],
        "confidence": round(float(predictions[top_indices[0]]) * 100, 2),
        "top_predictions": [
            {
                "class": classes[int(i)],
                "confidence": round(float(predictions[i]) * 100, 2)
            }
            for i in top_indices
        ]
    }
