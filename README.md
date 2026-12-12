# AI Driver Drowsiness Detector

Real-time fatigue monitoring that runs entirely in the browser (MediaPipe Face Landmarker). No video leaves the device.

Signals: eye closure (EAR + blink blendshapes), PERCLOS over 60 s, blink rate, yawns, head nodding, eyes off road, driver missing.
These roll up into a 0-100 drowsiness score (ALERT < 30 <= CAUTION < 60 <= DROWSY) with an audible siren and red flash when drowsy; events can be exported as CSV.

## Run locally
The camera needs `http://localhost` or HTTPS:

    python -m http.server 8000      # then open http://localhost:8000

## Deploy
    netlify deploy --prod --dir .

Calibration: look ahead with eyes open for ~3 s after starting (press C to redo).
Not a certified safety system. If you feel drowsy, stop driving and rest.
