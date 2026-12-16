"""Lightweight adaptive Voice Activity Detection (VAD) for 16kHz live audio."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np


@dataclass
class VADFrameResult:
    """Result of analyzing a single audio frame."""

    is_speech: bool
    rms: float
    voice_ratio: float
    threshold: float


class AdaptiveEnergyVAD:
    """Adaptive RMS + speech-band spectral ratio VAD.

    Works cleanly with YouTube live streams that have background music,
    room hum, or varying loudness without heavy neural VAD dependencies.
    """

    def __init__(
        self,
        sample_rate: int = 16000,
        base_threshold: float = 0.010,
        min_noise_floor: float = 0.002,
        max_noise_floor: float = 0.035,
    ) -> None:
        self.sample_rate = sample_rate
        self.base_threshold = base_threshold
        self.min_noise_floor = min_noise_floor
        self.max_noise_floor = max_noise_floor
        self._noise_floor = min(max(base_threshold * 0.5, min_noise_floor), max_noise_floor)
        self._hangover_frames = 0

    def reset(self) -> None:
        self._noise_floor = min(
            max(self.base_threshold * 0.5, self.min_noise_floor),
            self.max_noise_floor,
        )
        self._hangover_frames = 0

    def analyze(self, frame: np.ndarray) -> VADFrameResult:
        """Analyze a mono Float32 audio frame in [-1.0, 1.0]."""
        if frame.size == 0:
            return VADFrameResult(False, 0.0, 0.0, self.base_threshold)

        rms = float(np.sqrt(np.mean(np.square(frame, dtype=np.float64))))
        voice_ratio = self._voice_band_ratio(frame)

        dynamic_threshold = max(self.base_threshold, self._noise_floor * 2.2)

        # Speech if above dynamic threshold with speech-like spectrum,
        # or clearly loud energy (e.g. emphatic speech).
        raw_speech = (rms >= dynamic_threshold and voice_ratio >= 0.30) or (
            rms >= dynamic_threshold * 2.5
        )

        if raw_speech:
            self._hangover_frames = 2
            # Slowly adapt noise floor upward only slightly in case of constant loud bed
            self._noise_floor = min(
                self.max_noise_floor,
                self._noise_floor * 0.995 + min(rms, self.max_noise_floor) * 0.005,
            )
            is_speech = True
        else:
            # Track background noise floor during non-speech frames
            self._noise_floor = min(
                self.max_noise_floor,
                max(self.min_noise_floor, self._noise_floor * 0.92 + rms * 0.08),
            )
            if self._hangover_frames > 0:
                self._hangover_frames -= 1
                is_speech = True
            else:
                is_speech = False

        return VADFrameResult(
            is_speech=is_speech,
            rms=rms,
            voice_ratio=voice_ratio,
            threshold=dynamic_threshold,
        )

    def _voice_band_ratio(self, frame: np.ndarray) -> float:
        """Compute fraction of spectral power in the 150Hz–4000Hz human speech band."""
        if frame.size < 64:
            return 1.0
        windowed = frame * np.hanning(frame.size)
        spectrum = np.abs(np.fft.rfft(windowed)) ** 2
        total_power = float(np.sum(spectrum))
        if total_power <= 1e-12:
            return 0.0
        freqs = np.fft.rfftfreq(frame.size, d=1.0 / self.sample_rate)
        speech_mask = (freqs >= 150.0) & (freqs <= 4000.0)
        speech_power = float(np.sum(spectrum[speech_mask]))
        return speech_power / total_power


def find_best_split_index(
    audio: np.ndarray,
    sample_rate: int = 16000,
    search_tail_sec: float = 2.0,
    window_ms: int = 50,
) -> int:
    """Find the lowest-energy split point near the tail of a long speech segment.

    Prevents chopping words right in the middle during continuous monologues.
    """
    n = audio.size
    window = max(1, int(sample_rate * window_ms / 1000))
    search_samples = min(int(sample_rate * search_tail_sec), n // 2)
    if search_samples < window * 2:
        return n

    start = n - search_samples
    best_idx = n
    best_energy = float("inf")

    for pos in range(start, n - window + 1, window // 2):
        chunk = audio[pos : pos + window]
        energy = float(np.mean(np.square(chunk, dtype=np.float64)))
        if energy < best_energy:
            best_energy = energy
            best_idx = pos + window // 2

    return best_idx
