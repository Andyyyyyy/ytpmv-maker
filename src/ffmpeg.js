const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Helper to run ffmpeg commands as promises
function runFfmpeg(command) {
  return new Promise((resolve, reject) => {
    command
      .on('end', () => resolve())
      .on('error', (err) => {
        console.error('FFmpeg Error:', err.message);
        reject(err);
      })
      .run();
  });
}

function getTempDir() {
  const dir = path.join(os.tmpdir(), `mad_generator_${Date.now()}`);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Generate a single note's audio clip shifted in pitch, padded to exact length
async function generateAudioClip(sourceVideo, pitchOffset, soundDuration, clipDuration, outputPath) {
  const speedMultiplier = Math.pow(2, pitchOffset / 12);

  // We use asetrate to change sample rate (pitch + speed).
  // We have to assume standard 44100 sample rate for the input, so new rate is 44100 * speedMultiplier.
  const newSampleRate = Math.round(44100 * speedMultiplier);

  // We cut the INPUT file early (-t) to avoid reading unnecessary data,
  // but we also use `-t` on the OUTPUT to strictly guarantee the final duration
  // since asetrate modifies lengths.

  // The amount of source audio needed to produce `soundDuration` seconds of pitched audio:
  const sourceDurationNeeded = soundDuration * speedMultiplier;

  // Utilize `apad` to add infinite silence to the audio IF it ends before `clipDuration`,
  // then brutally truncate the stream exactly at `clipDuration`.
  return runFfmpegRaw(`ffmpeg -y -t ${sourceDurationNeeded} -i "${sourceVideo}" -vn -af "asetrate=${newSampleRate},aresample=44100,apad" -t ${clipDuration} -c:a pcm_s16le "${outputPath}"`);
}

const { exec } = require('child_process');

// Helper to run ffmpeg commands raw
function runFfmpegRaw(commandStr) {
  return new Promise((resolve, reject) => {
    exec(commandStr, (error, stdout, stderr) => {
      if (error) {
        console.error('Raw FFmpeg Error:', stderr);
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

// Generate a silent audio clip for gaps
async function generateSilentAudioClip(duration, outputPath) {
  return runFfmpegRaw(`ffmpeg -y -f lavfi -i anullsrc=r=44100 -t ${duration} -c:a pcm_s16le "${outputPath}"`);
}

// Helper to get video dimensions
function getVideoDimensions(sourceVideo) {
  return new Promise((resolve) => {
    ffmpeg.ffprobe(sourceVideo, (err, metadata) => {
      if (err) {
        console.warn('Could not probe video, defaulting to 1280x720');
        return resolve({ width: 1280, height: 720 });
      }
      const videoStream = metadata.streams.find(s => s.codec_type === 'video');
      if (videoStream && videoStream.width && videoStream.height) {
        let w = videoStream.width;
        let h = videoStream.height;
        // Ensure even dimensions for yuv420p
        if (w % 2 !== 0) w -= 1;
        if (h % 2 !== 0) h -= 1;
        resolve({ width: w, height: h });
      } else {
        resolve({ width: 1280, height: 720 });
      }
    });
  });
}

// Generate a video clip (plays at 1x speed, just trimmed and optionally mirrored)
async function generateVideoClip(sourceVideo, frames, flip, outputPath, width = 1280, height = 720) {
  const flipFilter = flip ? ",hflip" : "";
  const filterGraph = `fps=60,scale=${width}:${height},setsar=1${flipFilter}`;
  return runFfmpegRaw(`ffmpeg -y -stream_loop -1 -i "${sourceVideo}" -an -vf "${filterGraph}" -frames:v ${frames} -c:v libx264 -g 1 -keyint_min 1 -profile:v high -level 4.0 -video_track_timescale 60000 -pix_fmt yuv420p -r 60 "${outputPath}"`);
}

// Generate a black video clip for gaps
async function generateBlackVideoClip(frames, outputPath, width = 1280, height = 720) {
  return runFfmpegRaw(`ffmpeg -y -f lavfi -i "color=c=black:s=${width}x${height}:r=60" -frames:v ${frames} -c:v libx264 -g 1 -keyint_min 1 -profile:v high -level 4.0 -video_track_timescale 60000 -pix_fmt yuv420p -r 60 "${outputPath}"`);
}

// Stitch a list of files together using the concat demuxer
async function concatFiles(fileList, outputPath, isVideo) {
  if (fileList.length === 0) return;

  // Create a concat text file
  const concatFilePath = path.join(path.dirname(fileList[0]), 'concat.txt');
  const fileLines = fileList.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(concatFilePath, fileLines);

  const command = ffmpeg()
    .input(concatFilePath)
    .inputOptions(['-f concat', '-safe 0']);

  if (isVideo) {
    // Directly stream-copy the concatenated TS packets. Decoding them during concat demuxing causes NAL corruption.
    command.outputOptions([
      '-c:v copy'
    ]);
  } else {
    // Re-encode audio to ensure smooth timeline (sample-accurate WAV)
    command.outputOptions([
      '-c:a pcm_s16le'
    ]);
  }

  return runFfmpeg(command.save(outputPath));
}

// Multiplex (combine) an audio-only file and a video-only file together
async function muxAudioVideo(audioPath, videoPath, outputPath) {
  return runFfmpegRaw(`ffmpeg -y -i "${videoPath}" -i "${audioPath}" -c:v copy -c:a aac -b:a 192k -movflags +faststart -map 0:v:0 -map 1:a:0 -shortest "${outputPath}"`);
}

// Primary orchestrator
async function generateMAD(sourceVideo, notes, basePitch, finalOutput, audioOnly = false, maxDuration = Infinity) {
  const tempDir = getTempDir();
  console.log(`Working in temporary directory: ${tempDir}`);

  let dim = { width: 1280, height: 720 };
  if (!audioOnly) {
    dim = await getVideoDimensions(sourceVideo);
    console.log(`Using source video dimensions: ${dim.width}x${dim.height}`);
  }

  // Sort notes by start time just to be safe
  const sortedNotes = notes.sort((a, b) => a.time - b.time);

  // Calculate continuous timeline events safely avoiding overlaps
  // If there's an initial delay in the MIDI, we keep exactly ONE rest at the beginning
  // to maintain absolute mathematical sync with the song's timeline.
  const audioTimelineEvents = [];
  if (sortedNotes.length > 0 && sortedNotes[0].time > 0) {
    let initialRest = Math.min(sortedNotes[0].time, maxDuration);
    if (initialRest > 0.001) {
      audioTimelineEvents.push({ type: 'rest', duration: initialRest });
    }
  }

  let flipCounter = 0;

  for (let i = 0; i < sortedNotes.length; i++) {
    const note = sortedNotes[i];

    // Ignore notes that haven't started before the cutoff
    if (note.time >= maxDuration) break;

    // Timeline position: Disregard native durations for the timeline clip constraint. Force each clip to touch the next note.
    const nextNoteTime = (i + 1 < sortedNotes.length) ? sortedNotes[i + 1].time : (note.time + note.duration);
    let clipDuration = nextNoteTime - note.time;

    // Crop if we hit the user's overall cutoff limit
    if (note.time + clipDuration > maxDuration) {
      clipDuration = maxDuration - note.time;
    }

    if (clipDuration > 0.001) {
      // The audio sound itself shouldn't exceed the clip duration or its original note duration
      let soundDuration = Math.min(note.duration, clipDuration);

      audioTimelineEvents.push({
        type: 'note',
        duration: clipDuration,
        soundDuration: soundDuration,
        pitchOffset: note.midi - basePitch,
        flip: (flipCounter % 2 === 1) // Alternate cleanly even if we skip chord zeros
      });
      flipCounter++;
    }
  }

  // --- Generation Phase ---
  console.log(`Calculated ${audioTimelineEvents.length} audio events.`);

  console.log("Generating media slices...");

  const audioFiles = [];
  const videoFiles = [];

  for (let i = 0; i < audioTimelineEvents.length; i++) {
    const event = audioTimelineEvents[i];
    const aPath = path.join(tempDir, `audio_${String(i).padStart(4, '0')}.wav`);

    if (event.type === 'rest') {
      await generateSilentAudioClip(event.duration, aPath);
    } else {
      await generateAudioClip(sourceVideo, event.pitchOffset, event.soundDuration, event.duration, aPath);
    }

    audioFiles.push(aPath);

    // Simple progress logging
    if ((i + 1) % 10 === 0 || i === audioTimelineEvents.length - 1) {
      console.log(`Generated audio slice ${i + 1}/${audioTimelineEvents.length}`);
    }
  }

  if (!audioOnly) {
    const FPS = 60;
    const videoTimelineEvents = [];
    let currentFrame = 0;

    let flipIdx = 0;

    for (let i = 0; i < sortedNotes.length; i++) {
      const note = sortedNotes[i];
      if (note.time >= maxDuration) break;

      const nextNoteTime = (i + 1 < sortedNotes.length) ? sortedNotes[i + 1].time : (note.time + note.duration);
      const targetEndTime = Math.min(nextNoteTime, maxDuration);

      const endFrame = Math.round(targetEndTime * FPS);
      const frames = endFrame - currentFrame;

      if (frames > 0) {
        videoTimelineEvents.push({
          type: 'note',
          frames: frames,
          flip: (flipIdx % 2 === 1)
        });
        currentFrame = endFrame;
      }
      flipIdx++;
    }

    // console.log(videoTimelineEvents);
    console.log(`Calculated ${videoTimelineEvents.length} distinct video events.`);

    for (let i = 0; i < videoTimelineEvents.length; i++) {
      const event = videoTimelineEvents[i];
      const vPath = path.join(tempDir, `video_${String(i).padStart(4, '0')}.ts`);

      if (event.type === 'rest') {
        await generateBlackVideoClip(event.frames, vPath, dim.width, dim.height);
      } else {
        await generateVideoClip(sourceVideo, event.frames, event.flip, vPath, dim.width, dim.height);
      }

      videoFiles.push(vPath);
      // Simple progress logging
      if ((i + 1) % 10 === 0 || i === videoTimelineEvents.length - 1) {
        console.log(`Generated video slice ${i + 1}/${videoTimelineEvents.length}`);
      }
    }
  }

  // --- Assembly Phase ---
  console.log('Concatenating audio timeline...');
  const finalAudio = path.join(tempDir, 'final_audio.wav');
  await concatFiles(audioFiles, finalAudio, false);

  if (audioOnly) {
    // If audioOnly, we need to convert the final WAV to the requested AAC/MP4 directly
    console.log('Encoding final audio to compressed format...');
    await runFfmpegRaw(`ffmpeg -y -i "${finalAudio}" -c:a aac -b:a 192k "${finalOutput}"`);
    console.log('Done! Audio-only output saved.');
    return;
  }

  console.log('Concatenating video timeline...');
  const finalVideo = path.join(tempDir, 'final_video.ts');
  await concatFiles(videoFiles, finalVideo, true);

  console.log('Muxing final result...');
  await muxAudioVideo(finalAudio, finalVideo, finalOutput);

  console.log('Done! Temporary files are left in', tempDir, 'for debugging.');
}

module.exports = {
  generateMAD,
  generateAudioClip,
  generateSilentAudioClip
};
