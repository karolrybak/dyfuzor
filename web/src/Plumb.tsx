import React, { useState, useEffect, useRef } from 'react';

// ==========================================
// 1. Klasa syntezatora (Web Audio API)
// ==========================================
class UnderwaterSynth {
  private ctx: AudioContext | null = null;
  private mainGain: GainNode | null = null;

  // Referencje do węzłów w celu dynamicznej modulacji parametrów
  private bassOsc1: OscillatorNode | null = null;
  private bassOsc2: OscillatorNode | null = null;
  private bassLfo: OscillatorNode | null = null;

  private rumbleOsc: OscillatorNode | null = null;
  private rumbleNoise: AudioBufferSourceNode | null = null;
  private rumbleLfo: OscillatorNode | null = null;

  private noiseBuffer: AudioBuffer | null = null;

  public init() {
    if (!this.ctx) {
      const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
      this.ctx = new AudioContextClass();

      this.mainGain = this.ctx.createGain();
      this.mainGain.gain.value = 0.5; // głośność początkowa
      this.mainGain.connect(this.ctx.destination);

      this.noiseBuffer = this.createNoiseBuffer();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
  }

  private createNoiseBuffer(): AudioBuffer {
    if (!this.ctx) throw new Error("Context not initialized");
    const bufferSize = this.ctx.sampleRate * 2;
    const buffer = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  // Regulacja głównej głośności
  public setVolume(volume: number) {
    if (this.mainGain && this.ctx) {
      this.mainGain.gain.setValueAtTime(volume, this.ctx.currentTime);
    }
  }

  // --- DŹWIĘK 1: Bulgoczący Bas ---
  public startUnderwaterBass(frequency: number) {
    this.init();
    if (!this.ctx || !this.mainGain) return;

    this.stopUnderwaterBass();

    this.bassOsc1 = this.ctx.createOscillator();
    this.bassOsc1.type = 'sawtooth';
    this.bassOsc1.frequency.setValueAtTime(frequency, this.ctx.currentTime);

    this.bassOsc2 = this.ctx.createOscillator();
    this.bassOsc2.type = 'sawtooth';
    this.bassOsc2.frequency.setValueAtTime(frequency + 0.8, this.ctx.currentTime);

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 140;
    filter.Q.value = 7;

    this.bassLfo = this.ctx.createOscillator();
    this.bassLfo.type = 'sine';
    this.bassLfo.frequency.value = 6.2; // prędkość bulgotania

    const lfoGain = this.ctx.createGain();
    lfoGain.gain.value = 70;

    const bassGain = this.ctx.createGain();
    bassGain.gain.value = 0.5;

    this.bassLfo.connect(lfoGain);
    lfoGain.connect(filter.frequency);

    this.bassOsc1.connect(filter);
    this.bassOsc2.connect(filter);
    filter.connect(bassGain);
    bassGain.connect(this.mainGain);

    this.bassOsc1.start();
    this.bassOsc2.start();
    this.bassLfo.start();
  }

  public setBassFrequency(frequency: number) {
    if (this.bassOsc1 && this.bassOsc2 && this.ctx) {
      const now = this.ctx.currentTime;
      this.bassOsc1.frequency.setTargetAtTime(frequency, now, 0.1);
      this.bassOsc2.frequency.setTargetAtTime(frequency + 0.8, now, 0.1);
    }
  }

  public stopUnderwaterBass() {
    try {
      this.bassOsc1?.stop();
      this.bassOsc2?.stop();
      this.bassLfo?.stop();
    } catch (e) {}
    this.bassOsc1 = null;
    this.bassOsc2 = null;
    this.bassLfo = null;
  }

  // --- DŹWIĘK 2: Kolejowe Plumknięcie ---
  public playRailwayPlonk() {
    this.init();
    if (!this.ctx || !this.mainGain) return;

    const now = this.ctx.currentTime;

    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(380, now);
    osc.frequency.exponentialRampToValueAtTime(80, now + 0.15);

    const metalOsc = this.ctx.createOscillator();
    metalOsc.type = 'triangle';
    metalOsc.frequency.setValueAtTime(950, now);
    metalOsc.frequency.exponentialRampToValueAtTime(150, now + 0.1);

    const metalGain = this.ctx.createGain();
    metalGain.gain.setValueAtTime(0.12, now);
    metalGain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);

    const bandpass = this.ctx.createBiquadFilter();
    bandpass.type = 'bandpass';
    bandpass.frequency.setValueAtTime(550, now);
    bandpass.Q.value = 3.5;

    const ampGain = this.ctx.createGain();
    ampGain.gain.setValueAtTime(0.0, now);
    ampGain.gain.linearRampToValueAtTime(0.6, now + 0.005);
    ampGain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);

    const delay = this.ctx.createDelay();
    delay.delayTime.value = 0.16;

    const feedback = this.ctx.createGain();
    feedback.gain.value = 0.45;

    delay.connect(feedback);
    feedback.connect(delay);

    osc.connect(ampGain);
    metalOsc.connect(metalGain);
    metalGain.connect(ampGain);

    ampGain.connect(bandpass);
    
    bandpass.connect(this.mainGain);
    bandpass.connect(delay);
    delay.connect(this.mainGain);

    osc.start(now);
    metalOsc.start(now);
    
    osc.stop(now + 1.0);
    metalOsc.stop(now + 1.0);
  }

  // --- DŹWIĘK 3: Maszyneria w Studni ---
  public startWellMachinery(lfoSpeed: number) {
    this.init();
    if (!this.ctx || !this.mainGain || !this.noiseBuffer) return;

    this.stopWellMachinery();

    const now = this.ctx.currentTime;

    this.rumbleOsc = this.ctx.createOscillator();
    this.rumbleOsc.type = 'sine';
    this.rumbleOsc.frequency.value = 46; // stały niski poddźwięk

    this.rumbleNoise = this.ctx.createBufferSource();
    this.rumbleNoise.buffer = this.noiseBuffer;
    this.rumbleNoise.loop = true;

    const noiseFilter = this.ctx.createBiquadFilter();
    noiseFilter.type = 'bandpass';
    noiseFilter.frequency.value = 75;
    noiseFilter.Q.value = 4.0;

    this.rumbleLfo = this.ctx.createOscillator();
    this.rumbleLfo.type = 'sine';
    this.rumbleLfo.frequency.setValueAtTime(lfoSpeed, now);

    const modulatorGain = this.ctx.createGain();
    modulatorGain.gain.value = 0.25; 

    const pulseGain = this.ctx.createGain();
    pulseGain.gain.value = 0.5;

    this.rumbleLfo.connect(modulatorGain);
    modulatorGain.connect(pulseGain.gain);

    this.rumbleOsc.connect(pulseGain);
    
    this.rumbleNoise.connect(noiseFilter);
    noiseFilter.connect(pulseGain);

    pulseGain.connect(this.mainGain);

    this.rumbleOsc.start(now);
    this.rumbleNoise.start(now);
    this.rumbleLfo.start(now);
  }

  public setWellSpeed(speed: number) {
    if (this.rumbleLfo && this.ctx) {
      this.rumbleLfo.frequency.setTargetAtTime(speed, this.ctx.currentTime, 0.2);
    }
  }

  public stopWellMachinery() {
    try {
      this.rumbleOsc?.stop();
      this.rumbleNoise?.stop();
      this.rumbleLfo?.stop();
    } catch (e) {}
    this.rumbleOsc = null;
    this.rumbleNoise = null;
    this.rumbleLfo = null;
  }

  public stopAll() {
    this.stopUnderwaterBass();
    this.stopWellMachinery();
  }
}

// ==========================================
// 2. Komponent React (TSX)
// ==========================================
export const UnderwaterGenerator: React.FC = () => {
  // Przechowywanie instancji syntezatora w referencji, by przetrwała re-rendery
  const synthRef = useRef<UnderwaterSynth | null>(null);

  // Stany interfejsu użytkownika
  const [volume, setVolume] = useState<number>(0.5);
  const [isBassActive, setIsBassActive] = useState<boolean>(false);
  const [bassFreq, setBassFreq] = useState<number>(55); // Hz (domyślnie nuta A)
  const [isWellActive, setIsWellActive] = useState<boolean>(false);
  const [wellSpeed, setWellSpeed] = useState<number>(0.45); // Hz (prędkość pracy pomp)

  // Inicjalizacja syntezatora przy pierwszym renderze
  useEffect(() => {
    synthRef.current = new UnderwaterSynth();

    // Czyszczenie i zatrzymanie dźwięków po odmontowaniu komponentu
    return () => {
      synthRef.current?.stopAll();
    };
  }, []);

  // Obsługa zmiany ogólnej głośności
  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    synthRef.current?.setVolume(val);
  };

  // Obsługa włączenia/wyłączenia basu
  const toggleBass = () => {
    if (!synthRef.current) return;
    if (isBassActive) {
      synthRef.current.stopUnderwaterBass();
      setIsBassActive(false);
    } else {
      synthRef.current.startUnderwaterBass(bassFreq);
      setIsBassActive(true);
    }
  };

  // Reakcja na zmianę suwaka częstotliwości basu
  const handleBassFreqChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseInt(e.target.value, 10);
    setBassFreq(val);
    synthRef.current?.setBassFrequency(val);
  };

  // Obsługa wyzwolenia plumknięcia
  const triggerPlonk = () => {
    synthRef.current?.playRailwayPlonk();
  };

  // Obsługa włączenia/wyłączenia maszynerii w studni
  const toggleWell = () => {
    if (!synthRef.current) return;
    if (isWellActive) {
      synthRef.current.stopWellMachinery();
      setIsWellActive(false);
    } else {
      synthRef.current.startWellMachinery(wellSpeed);
      setIsWellActive(true);
    }
  };

  // Reakcja na zmianę prędkości pracy maszynerii
  const handleWellSpeedChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setWellSpeed(val);
    synthRef.current?.setWellSpeed(val);
  };

  // Wyciszenie wszystkiego
  const stopAllSounds = () => {
    synthRef.current?.stopAll();
    setIsBassActive(false);
    setIsWellActive(false);
  };

  return (
    <div style={styles.container}>
      <h1 style={styles.title}>Atmosfera Podwodnego Świata</h1>
      <p style={styles.subtitle}>
        Generator głębokich basów, metalicznych spięć i podziemnej maszynerii.
      </p>

      {/* --- GŁÓWNA GŁOŚNOŚĆ --- */}
      <div style={styles.card}>
        <div style={styles.controlRow}>
          <label style={styles.label}>Głośność ogólna:</label>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={volume}
            onChange={handleVolumeChange}
            style={styles.slider}
          />
          <span style={styles.valueText}>{Math.round(volume * 100)}%</span>
        </div>
      </div>

      <div style={styles.grid}>
        {/* --- PANEL: BULGOCZĄCY BAS --- */}
        <div style={{ ...styles.card, borderColor: isBassActive ? '#10b981' : '#2d3748' }}>
          <h2 style={styles.cardTitle}>Bulgoczący Bas</h2>
          <p style={styles.cardDescription}>
            Niskie, brzęczące fale przefiltrowane przez wodny rezonans.
          </p>
          <button
            onClick={toggleBass}
            style={{
              ...styles.button,
              backgroundColor: isBassActive ? '#10b981' : '#1e293b',
            }}
          >
            {isBassActive ? 'Zatrzymaj Bas' : 'Uruchom Bas'}
          </button>

          <div style={styles.controlRow}>
            <label style={styles.label}>Ton: {bassFreq} Hz</label>
            <input
              type="range"
              min="40"
              max="110"
              step="1"
              value={bassFreq}
              onChange={handleBassFreqChange}
              disabled={!isBassActive}
              style={{ ...styles.slider, opacity: isBassActive ? 1 : 0.4 }}
            />
          </div>
        </div>

        {/* --- PANEL: DZIWNE PLUMKNIĘCIA --- */}
        <div style={styles.card}>
          <h2 style={styles.cardTitle}>Kolejowe Plumknięcie</h2>
          <p style={styles.cardDescription}>
            Szybkie, metaliczne uderzenie ze specyficznym echem zniekształconego głośnika.
          </p>
          <button
            onClick={triggerPlonk}
            style={{ ...styles.button, backgroundColor: '#3b82f6' }}
          >
            Wyzwól Impuls ⚡
          </button>
        </div>

        {/* --- PANEL: MASZYNY W STUDNI --- */}
        <div style={{ ...styles.card, borderColor: isWellActive ? '#f59e0b' : '#2d3748' }}>
          <h2 style={styles.cardTitle}>Dudnienie w Studni</h2>
          <p style={styles.cardDescription}>
            Niskie pulsowanie i tarcie rdzawych tłoków w ciemnej, zamkniętej przestrzeni.
          </p>
          <button
            onClick={toggleWell}
            style={{
              ...styles.button,
              backgroundColor: isWellActive ? '#f59e0b' : '#1e293b',
            }}
          >
            {isWellActive ? 'Wyłącz Maszyny' : 'Włącz Maszyny'}
          </button>

          <div style={styles.controlRow}>
            <label style={styles.label}>Cykl: {wellSpeed.toFixed(2)} Hz</label>
            <input
              type="range"
              min="0.15"
              max="1.8"
              step="0.05"
              value={wellSpeed}
              onChange={handleWellSpeedChange}
              disabled={!isWellActive}
              style={{ ...styles.slider, opacity: isWellActive ? 1 : 0.4 }}
            />
          </div>
        </div>
      </div>

      <div style={styles.footer}>
        <button onClick={stopAllSounds} style={styles.stopButton}>
          Wycisz Całość
        </button>
      </div>
    </div>
  );
};

// ==========================================
// 3. Style inline (dla łatwej przenaszalności)
// ==========================================
const styles: { [key: string]: React.CSSProperties } = {
  container: {
    backgroundColor: '#0b1119',
    color: '#f1f5f9',
    padding: '40px 20px',
    borderRadius: '16px',
    maxWidth: '850px',
    margin: '40px auto',
    fontFamily: 'system-ui, -apple-system, sans-serif',
    boxShadow: '0 10px 30px rgba(0,0,0,0.5)',
  },
  title: {
    fontSize: '28px',
    fontWeight: 'bold',
    textAlign: 'center',
    margin: '0 0 10px 0',
    color: '#38bdf8',
  },
  subtitle: {
    fontSize: '15px',
    color: '#94a3b8',
    textAlign: 'center',
    margin: '0 0 30px 0',
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
    gap: '20px',
    marginBottom: '30px',
  },
  card: {
    backgroundColor: '#162231',
    border: '2px solid #233549',
    borderRadius: '12px',
    padding: '20px',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    transition: 'border-color 0.3s ease',
  },
  cardTitle: {
    fontSize: '18px',
    fontWeight: 'bold',
    margin: '0 0 8px 0',
  },
  cardDescription: {
    fontSize: '13px',
    color: '#94a3b8',
    margin: '0 0 20px 0',
    lineHeight: '1.4',
  },
  button: {
    border: 'none',
    color: '#fff',
    padding: '12px 18px',
    borderRadius: '8px',
    cursor: 'pointer',
    fontWeight: 'bold',
    fontSize: '14px',
    transition: 'opacity 0.2s',
    marginBottom: '15px',
  },
  controlRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    marginTop: '10px',
  },
  label: {
    fontSize: '12px',
    color: '#cbd5e1',
    minWidth: '80px',
  },
  slider: {
    flex: 1,
    cursor: 'pointer',
    accentColor: '#38bdf8',
  },
  valueText: {
    fontSize: '13px',
    color: '#38bdf8',
    minWidth: '35px',
    textAlign: 'right',
  },
  footer: {
    textAlign: 'center',
    borderTop: '1px solid #233549',
    paddingTop: '20px',
  },
  stopButton: {
    backgroundColor: '#ef4444',
    border: 'none',
    color: '#fff',
    padding: '12px 30px',
    borderRadius: '8px',
    cursor: 'pointer',
    fontWeight: 'bold',
    fontSize: '15px',
    boxShadow: '0 4px 12px rgba(239, 68, 68, 0.3)',
  },
};