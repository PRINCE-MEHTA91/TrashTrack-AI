# Image preprocessing for the TrashTrack YOLO26s ONNX classifier.
# Preprocessing: EXIF-orient -> RGB -> center-crop square -> resize 224x224 -> float32 [0, 1] -> NCHW (1, 3, 224, 224).

import io
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

TARGET_SIZE = (224, 224)
MAX_FILE_BYTES = 10 * 1024 * 1024  # 10 MB limit

ALLOWED_MIME_TYPES = {
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/bmp",
    "image/tiff",
}

def validate_and_load_image(file_bytes: bytes, content_type: str = "") -> Image.Image:
    """Validate uploaded bytes and return a PIL Image. Raises ValueError on bad input."""
    if len(file_bytes) > MAX_FILE_BYTES:
        raise ValueError(
            f"Uploaded file is too large ({len(file_bytes) // 1024} KB). "
            f"Maximum allowed size is {MAX_FILE_BYTES // (1024 * 1024)} MB."
        )

    if content_type and content_type.split(";")[0].strip().lower() not in ALLOWED_MIME_TYPES:
        raise ValueError(
            f"Unsupported file type '{content_type}'. "
            f"Accepted types: JPEG, PNG, WebP, BMP, TIFF."
        )

    try:
        img = Image.open(io.BytesIO(file_bytes))
        img.verify()
    except (UnidentifiedImageError, Exception) as exc:
        raise ValueError(f"The uploaded file is not a valid image: {exc}") from exc

    img = Image.open(io.BytesIO(file_bytes))
    return img

def preprocess_image(img: Image.Image) -> np.ndarray:
    """EXIF-orient -> RGB -> center-crop square -> resize 224x224 -> float32 [0, 1] -> NCHW (1, 3, 224, 224)."""
    img = ImageOps.exif_transpose(img).convert("RGB")
    width, height = img.size
    crop_size = min(width, height)
    left = (width - crop_size) // 2
    top = (height - crop_size) // 2
    img = img.crop((left, top, left + crop_size, top + crop_size))
    img = img.resize(TARGET_SIZE, Image.Resampling.BILINEAR)
    arr = np.array(img, dtype=np.float32) / 255.0
    arr = np.transpose(arr, (2, 0, 1))  # HWC -> CHW
    arr = np.expand_dims(arr, axis=0)   # (1, 3, 224, 224)
    return arr
