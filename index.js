const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const fs = require('fs');
const { Midi } = require('@tonejs/midi');
const { generateMAD } = require('./src/ffmpeg');

const argv = yargs(hideBin(process.argv))
  .option('video', {
    alias: 'v',
    description: 'Path to source video',
    type: 'string',
    default: './input.mp4'
  })
  .option('midi', {
    alias: 'm',
    description: 'Path to target midi file',
    type: 'string',
    default: './input.mid'
  })
  .option('channel', {
    alias: 'c',
    description: 'MIDI track/channel index to use',
    type: 'number',
    default: 0
  })
  .option('basePitch', {
    alias: 'b',
    description: 'MIDI Pitch value describing the un-shifted source video note (60 is C4)',
    type: 'number',
    default: 60
  })
  .option('output', {
    alias: 'o',
    description: 'Output file name',
    type: 'string',
    default: 'output.mp4'
  })
  .option('info', {
    alias: 'i',
    description: 'Print MIDI file information and exit',
    type: 'boolean',
    default: false
  })
  .option('audioOnly', {
    alias: 'a',
    description: 'Only generate the audio track (useful for debugging)',
    type: 'boolean',
    default: false
  })
  .option('tenSeconds', {
    alias: 't',
    description: 'Only generate the first 10 seconds of output',
    type: 'boolean',
    default: false
  })
  .option('debugNotes', {
    alias: 'd',
    description: 'Output the parsed MIDI notes to the specified file and exit',
    type: 'string'
  })
  .help()
  .alias('help', 'h')
  .argv;

async function main() {
  if (!fs.existsSync(argv.midi)) {
    console.error(`Error: Source MIDI not found at ${argv.midi}`);
    process.exit(1);
  }

  // Parse MIDI
  const midiData = fs.readFileSync(argv.midi);
  const midi = new Midi(midiData);

  if (argv.info) {
    console.log(`--- MIDI Information ---`);
    console.log(`File: ${argv.midi}`);
    console.log(`Number of tracks: ${midi.tracks.length}`);
    midi.tracks.forEach((track, index) => {
      const name = track.name || track.instrument.name || 'Unknown';
      console.log(`  Track ${index}: [${name}] - ${track.notes.length} notes`);
    });
    process.exit(0);
  }

  console.log(`Using Video: ${argv.video}`);
  console.log(`Using MIDI: ${argv.midi}`);
  console.log(`Targeting Track: ${argv.channel}`);

  if (!fs.existsSync(argv.video)) {
    console.error(`Error: Source video not found at ${argv.video}`);
    process.exit(1);
  }

  if (argv.channel >= midi.tracks.length) {
    console.error(`Error: MIDI only contains ${midi.tracks.length} tracks. Track index ${argv.channel} is invalid.`);
    process.exit(1);
  }

  const track = midi.tracks[argv.channel];
  const notes = track.notes;
  
  if (notes.length === 0) {
    console.error(`Error: Target track contains 0 notes.`);
    process.exit(1);
  }

  console.log(`Parsed ${notes.length} notes from MIDI track.`);
  
  if (argv.debugNotes) {
    fs.writeFileSync(argv.debugNotes, JSON.stringify(notes, null, 2));
    console.log(`Debug: Wrote parsed notes to ${argv.debugNotes}`);
    process.exit(0);
  }

  // Call generator pipeline
  try {
    const maxDuration = argv.tenSeconds ? 10 : Infinity;
    await generateMAD(argv.video, notes, argv.basePitch, argv.output, argv.audioOnly, maxDuration);
    console.log(`Successfully generated ${argv.output}!`);
  } catch (error) {
    console.error("Failed to generate MAD video:");
    console.error(error);
  }
}

main();
