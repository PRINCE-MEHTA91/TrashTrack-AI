from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from tensorflow.keras.models import load_model
from tensorflow.keras.applications.mobilenet_v2 import preprocess_input
from PIL import Image, UnidentifiedImageError
import numpy as np
import io
from pathlib import Path

app = FastAPI(title="TrashTrack AI ML Service")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

MODEL_PATH = Path(__file__).parent / "models" / "trashtrack_mobilenet_best.keras"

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

model = load_model(MODEL_PATH)

@app.get("/")
def root():
    return {
        "service": "TrashTrack AI ML Service",
        "model": "MobileNetV2",
        "classes": 9,
        "model_loaded": model is not None,
        "endpoints": {
            "health": "GET /health",
            "predict": "POST /predict  (multipart/form-data, field: 'file')"
        }
    }

@app.get("/health")
def health():
    return {"status": "running", "model_loaded": model is not None}

@app.post("/predict")
async def predict(file: UploadFile = File(...)):

    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(400, "Please upload a valid image")

    contents = await file.read()

    if len(contents) > 5 * 1024 * 1024:
        raise HTTPException(413, "Image must be under 5 MB")

    try:
        image = Image.open(io.BytesIO(contents)).convert("RGB")
    except (UnidentifiedImageError, OSError):
        raise HTTPException(400, "Invalid image file")

    image = image.resize((224, 224))

    image_array = np.array(image, dtype=np.float32)
    image_array = preprocess_input(image_array)
    image_array = np.expand_dims(image_array, axis=0)

    predictions = model.predict(image_array, verbose=0)[0]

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
