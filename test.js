const fs = require('fs');
const { Midi } = require('@tonejs/midi');
const { execSync } = require('child_process');
const { generateAudioClip } = require('./src/ffmpeg'); // Expose the raw audio generator
const path = require('path');

// We need to temporarily export generateAudioClip from ffmpeg.js to test it directly.
// (I will add it to the exports in ffmpeg.js as well)

console.log("Generating sample MIDI...");
const midi = new Midi();
const track = midi.addTrack();
track.instrument.number = 0; // acoustic grand piano
// Add 4 quarter notes at 120bpm (1 beat = 0.5s)
// C4 (60), D4 (62), E4 (64), F4 (65)
// Add a gap after the first two
track.addNote({ midi: 60, time: 0, duration: 0.5 });
track.addNote({ midi: 62, time: 0.5, duration: 0.5 });
// 0.5s rest here
track.addNote({ midi: 64, time: 1.5, duration: 0.5 });
track.addNote({ midi: 65, time: 2.0, duration: 0.5 });

fs.writeFileSync('input.mid', new Buffer.from(midi.toArray()));

console.log("Generating sample Video (2 seconds, 60fps, C4 beep)...");
execSync('ffmpeg -y -f lavfi -i "nullsrc=s=1280x720:d=2:r=60,geq=r=255*(X/W):g=0:b=255*(1-X/W)" -f lavfi -i "sine=frequency=261.63:duration=2" -c:v libx264 -c:a aac -pix_fmt yuv420p input.mp4');

console.log("Samples generated!");

async function runVerification() {
  console.log("\\n--- Verifying Exact Audio Length ---");
  const testOutputPath = path.join(__dirname, 'test_audio.wav');
  const targetDuration = track.notes[0].duration; // 0.5 seconds
  const pitchOffset = track.notes[0].midi - 60; // 0 offset for the first note (C4)

  console.log(`Generating clip for first note (Pitch offset: ${pitchOffset}, Target Duration: ${targetDuration}s)...`);
  
  await generateAudioClip('input.mp4', pitchOffset, targetDuration, targetDuration, testOutputPath);
  
  // Use ffprobe to get the exact duration of the generated file
  const probeCmd = `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${testOutputPath}"`;
  const actualDurationStr = execSync(probeCmd).toString().trim();
  const actualDuration = parseFloat(actualDurationStr);

  console.log(`Requested Duration: ${targetDuration.toFixed(6)}s`);
  console.log(`Actual Duration:    ${actualDuration.toFixed(6)}s`);
  
  const diff = Math.abs(targetDuration - actualDuration);
  if (diff > 0.05) {
    console.error(`❌ Fail: Duration mismatch is too high! (Diff: ${diff.toFixed(6)}s)`);
  } else {
    console.log(`✅ Success: Duration matches closely! (Diff: ${diff.toFixed(6)}s)`);
  }

  console.log("\\n--- Verifying Exact Silence Length ---");
  const testRestPath = path.join(__dirname, 'test_rest.wav');
  console.log(`Generating silent clip (Target Duration: ${targetDuration}s)...`);
  
  // Also temporarily export generateSilentAudioClip from ffmpeg.js
  const { generateSilentAudioClip } = require('./src/ffmpeg');
  await generateSilentAudioClip(targetDuration, testRestPath);

  const probeCmdRest = `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${testRestPath}"`;
  const actualRestDurationStr = execSync(probeCmdRest).toString().trim();
  const actualRestDuration = parseFloat(actualRestDurationStr);

  console.log(`Requested Duration: ${targetDuration.toFixed(6)}s`);
  console.log(`Actual Duration:    ${actualRestDuration.toFixed(6)}s`);
  
  const restDiff = Math.abs(targetDuration - actualRestDuration);
  if (restDiff > 0.05) {
    console.error(`❌ Fail: Rest Duration mismatch is too high! (Diff: ${restDiff.toFixed(6)}s)`);
  } else {
    console.log(`✅ Success: Rest Duration matches closely! (Diff: ${restDiff.toFixed(6)}s)`);
  }
}

runVerification();
