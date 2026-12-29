#!/usr/bin/env python3
import argparse
import os
from pathlib import Path
import soundfile as sf
from kokoro_onnx import Kokoro


def resolve_lang_from_voice(voice: str) -> str:
    prefix = (voice or "af_heart").strip().lower()[:1]
    return {
        "a": "en-us",
        "b": "en-gb",
        "e": "es",
        "f": "fr-fr",
        "h": "hi",
        "i": "it",
        "j": "ja",
        "p": "pt-br",
        "z": "cmn",
    }.get(prefix, "en-us")


def resolve_model_paths() -> tuple[str, str]:
    cache_root = Path.home() / ".cache" / "hyperframes" / "tts"
    model_path = os.environ.get("KOKORO_MODEL_PATH", "").strip() or str(
        cache_root / "models" / "kokoro-v1.0.onnx"
    )
    voices_path = os.environ.get("KOKORO_VOICES_PATH", "").strip() or str(
        cache_root / "voices" / "voices-v1.0.bin"
    )
    return model_path, voices_path


def main() -> None:
    parser = argparse.ArgumentParser(description="Kokoro-82M ONNX TTS synthesizer")
    parser.add_argument("--text-file", required=True)
    parser.add_argument("--out-wav", required=True)
    parser.add_argument("--voice", default="af_heart")
    parser.add_argument("--speed", type=float, default=1.0)
    args = parser.parse_args()

    text = Path(args.text_file).read_text(encoding="utf-8").strip()
    if not text:
        raise ValueError("Input text is empty")

    model_path, voices_path = resolve_model_paths()
    if not os.path.exists(model_path):
        raise FileNotFoundError(f"Kokoro ONNX model not found at {model_path}")
    if not os.path.exists(voices_path):
        raise FileNotFoundError(f"Kokoro voices binary not found at {voices_path}")

    kokoro = Kokoro(model_path, voices_path)
    available = set(kokoro.get_voices())
    voice = args.voice.strip() if args.voice.strip() in available else "af_heart"
    lang = resolve_lang_from_voice(voice)
    speed = max(0.7, min(1.4, float(args.speed)))

    samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=lang)
    Path(args.out_wav).parent.mkdir(parents=True, exist_ok=True)
    sf.write(args.out_wav, samples, sample_rate)


if __name__ == "__main__":
    main()
