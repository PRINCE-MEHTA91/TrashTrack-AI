# Inference utilities for the TrashTrack YOLO26s ONNX waste classifier.

from __future__ import annotations
import numpy as np

CLASS_NAMES: list[str] = [
    "Cardboard",          # 0
    "Food Organics",      # 1
    "Glass",              # 2
    "Metal",              # 3
    "Miscellaneous Trash",# 4
    "Paper",              # 5
    "Plastic",            # 6
    "Textile Trash",      # 7
    "Vegetation",         # 8
]

NUM_CLASSES = len(CLASS_NAMES)  # 9
TOP_K = 3

def run_prediction(session, preprocessed_image: np.ndarray) -> dict:
    """Run ONNX inference; return top-1 class + top-3 predictions with confidence %."""
    input_name = session.get_inputs()[0].name
    output_name = session.get_outputs()[0].name
    raw_output = session.run([output_name], {input_name: preprocessed_image})[0]
    probabilities: np.ndarray = raw_output[0]

    top1_idx: int = int(np.argmax(probabilities))
    top1_conf: float = round(float(probabilities[top1_idx]) * 100, 2)
    top1_class: str = CLASS_NAMES[top1_idx]

    top_k_indices = np.argsort(probabilities)[::-1][:TOP_K]
    top_predictions = [
        {
            "class": CLASS_NAMES[int(i)],
            "confidence": round(float(probabilities[int(i)]) * 100, 2),
        }
        for i in top_k_indices
    ]

    return {
        "success": True,
        "waste_type": top1_class,
        "confidence": top1_conf,
        "top_predictions": top_predictions,
    }
