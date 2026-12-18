from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.middleware.cors import CORSMiddleware
import onnxruntime as ort
from PIL import Image, UnidentifiedImageError
import io
from pathlib import Path
from utils.preprocessing import preprocess_image
from utils.prediction import CLASS_NAMES, run_prediction

app = FastAPI(title="TrashTrack AI ML Service (YOLO26s ONNX)")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

MODEL_PATH = Path(__file__).parent / "models" / "TrashTrack_cls_best.onnx"
classes = CLASS_NAMES

if not MODEL_PATH.exists():
    raise RuntimeError(f"Model file not found at {MODEL_PATH}")

session = ort.InferenceSession(str(MODEL_PATH), providers=["CPUExecutionProvider"])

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
        image = Image.open(io.BytesIO(contents))
    except (UnidentifiedImageError, OSError):
        raise HTTPException(400, "Invalid image file")

    image_array = preprocess_image(image)
    return run_prediction(session, image_array)
