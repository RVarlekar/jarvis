"""ElevenLabs speech in and out. The API key lives here, server-side, and nowhere else."""
import json
import os
import uuid
import urllib.error
import urllib.request

API = "https://api.elevenlabs.io/v1"
DEFAULT_VOICE = "JBFqnCBsd6RMkjVDRZzb"  # override with ELEVENLABS_VOICE_ID
MAX_SPEAK_CHARS = 600                    # cost guard: one spoken line, not an essay


class VoiceError(Exception):
    pass


def _key():
    return os.environ.get("ELEVENLABS_API_KEY", "").strip()


def available():
    return bool(_key())


def _call(req, timeout=60):
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "ignore")[:300]
        if e.code in (401, 403):
            raise VoiceError(f"ElevenLabs rejected the API key (HTTP {e.code}). {detail}")
        if e.code == 429:
            raise VoiceError("ElevenLabs rate limit or quota reached (HTTP 429).")
        raise VoiceError(f"ElevenLabs error HTTP {e.code}: {detail}")
    except (urllib.error.URLError, TimeoutError) as e:
        raise VoiceError(f"Could not reach ElevenLabs: {getattr(e, 'reason', e)}")


def speak(text):
    """text -> mp3 bytes."""
    if not available():
        raise VoiceError("No ELEVENLABS_API_KEY set; voice output is off.")
    text = text.strip()[:MAX_SPEAK_CHARS]
    if not text:
        raise VoiceError("Nothing to say.")
    voice = os.environ.get("ELEVENLABS_VOICE_ID") or DEFAULT_VOICE
    model = os.environ.get("ELEVENLABS_TTS_MODEL") or "eleven_flash_v2_5"
    req = urllib.request.Request(
        f"{API}/text-to-speech/{voice}?output_format=mp3_44100_128",
        data=json.dumps({"text": text, "model_id": model}).encode(),
        headers={"xi-api-key": _key(), "Content-Type": "application/json", "Accept": "audio/mpeg"})
    return _call(req)


def transcribe(audio, mime="audio/webm"):
    """audio bytes -> transcript text, via ElevenLabs Scribe."""
    if not available():
        raise VoiceError("No ELEVENLABS_API_KEY set; speech input is off.")
    if len(audio) < 800:
        return ""
    ext = "mp4" if "mp4" in mime else "ogg" if "ogg" in mime else "wav" if "wav" in mime else "webm"
    boundary = uuid.uuid4().hex
    body = b""
    for k, v in (("model_id", "scribe_v1"), ("tag_audio_events", "false")):
        body += f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
    body += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="turn.{ext}"\r\n'
             f'Content-Type: {mime}\r\n\r\n').encode() + audio + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(f"{API}/speech-to-text", data=body, headers={
        "xi-api-key": _key(), "Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        return json.loads(_call(req)).get("text", "").strip()
    except ValueError:
        raise VoiceError("ElevenLabs returned something that was not JSON.")
