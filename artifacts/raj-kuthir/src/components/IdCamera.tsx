import { useEffect, useRef, useState } from 'react';
import { CameraIcon, CloseIcon, SpinnerIcon } from '@/components/icons';
import { CAMERA_CONSTRAINTS, canUseLiveCamera, cameraErrorMessage } from '@/lib/id-camera';

/**
 * Full-screen camera for one side of one guest's ID: aim inside the card
 * frame, capture, look at the still, then retake or use it. The still is
 * handed back as a JPEG File, so the page checks it like any chosen photo.
 * Nothing is uploaded from here, and the camera stops as soon as it closes.
 * Where the live camera can't start, the phone's own camera app is offered.
 */
export default function IdCamera({ label, onCapture, onClose }: { label: string; onCapture: (file: File) => void; onClose: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [still, setStill] = useState<{ blob: Blob; url: string } | null>(null);

  const stop = () => { streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; };

  const start = async () => {
    setStarting(true); setError(null);
    if (!canUseLiveCamera({ isSecureContext: window.isSecureContext, mediaDevices: navigator.mediaDevices })) {
      setError(cameraErrorMessage(undefined)); setStarting(false); return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia(CAMERA_CONSTRAINTS);
      streamRef.current = stream;
      if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play().catch(() => undefined); }
    } catch (e) {
      setError(cameraErrorMessage(e instanceof DOMException ? e.name : undefined));
    } finally { setStarting(false); }
  };

  useEffect(() => {
    void start();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); stop(); };
  }, []);

  useEffect(() => () => { if (still) URL.revokeObjectURL(still.url); }, [still]);

  const capture = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    canvas.getContext('2d')?.drawImage(video, 0, 0);
    canvas.toBlob((blob) => { if (blob) setStill({ blob, url: URL.createObjectURL(blob) }); }, 'image/jpeg', 0.92);
  };

  const use = () => {
    if (!still) return;
    stop();
    onCapture(new File([still.blob], `${label.replace(/\W+/g, '-').toLowerCase() || 'id'}.jpg`, { type: 'image/jpeg' }));
  };

  const button = 'rounded-full px-5 py-3 text-sm font-semibold';
  return <div role="dialog" aria-modal="true" aria-label={`Photograph ${label}`} className="fixed inset-0 z-50 flex flex-col bg-black text-white">
    <div className="flex items-center justify-between gap-3 px-4 py-3"><span className="text-sm font-semibold">{label}</span><button type="button" onClick={onClose} aria-label="Close camera" className="rounded-full p-2"><CloseIcon size="md" /></button></div>
    <div className="relative min-h-0 flex-1 overflow-hidden">
      {/* The video stays mounted under the still, so Retake goes straight back to the live picture. */}
      <video ref={videoRef} playsInline muted autoPlay className={`h-full w-full object-cover ${still ? 'hidden' : ''}`} />
      {still ? <img src={still.url} alt={`Photo of ${label}`} className="absolute inset-0 h-full w-full object-contain" />
        : <>
          {!error && <div className="pointer-events-none absolute inset-0 flex items-center justify-center"><div className="aspect-[1.6] w-[86%] max-w-[560px] rounded-xl border-2 border-white/90 shadow-[0_0_0_9999px_rgba(0,0,0,0.4)]" /></div>}
          {starting && <div className="absolute inset-0 flex items-center justify-center"><SpinnerIcon size="md" className="animate-spin" /></div>}
          {error && <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-6 text-center"><p className="max-w-sm text-sm leading-6" role="alert">{error}</p>
            <label className={`${button} cursor-pointer bg-white text-black`}><CameraIcon className="mr-2 inline" />Use phone camera<input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) { stop(); onCapture(f); } }} data-testid="input-camera-fallback" /></label></div>}
        </>}
    </div>
    <div className="px-4 pb-6 pt-3 text-center">
      <p className="mb-3 text-xs leading-5 text-white/80">{still ? 'Check that the text is sharp and all four corners show.' : 'Fit the ID inside the frame, in good light, with all four corners showing.'}</p>
      {still
        ? <div className="flex justify-center gap-3"><button type="button" onClick={() => setStill(null)} className={`${button} border border-white/60`} data-testid="button-camera-retake">Retake</button><button type="button" onClick={use} className={`${button} bg-white text-black`} data-testid="button-camera-use">Use this photo</button></div>
        : !error && <button type="button" onClick={capture} disabled={starting} className={`${button} bg-white text-black disabled:opacity-50`} data-testid="button-camera-capture"><CameraIcon className="mr-2 inline" />Take photo</button>}
    </div>
  </div>;
}
