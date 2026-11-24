// What a person agrees to before their voice is put on file. The exact words are stored with the consent record.
// They describe what the system really does (see platform/docs/VOICE_SIGNATURE.md and SECURITY.md).

export const CONSENT_STATEMENT =
  "I agree that a few spoken samples of my voice may be turned into a voice profile (a list of numbers, not a " +
  "recording) kept by my company's ASK system, and used to put my name on the lines I speak in transcripts of " +
  "recordings made by my company's lockets. I understand that those recordings are processed by Google's speech " +
  "services to make transcripts and summaries, that my company's managers can see my name in them, and that I can " +
  "withdraw this agreement at any time, which deletes my voice profile.";

export const SAMPLE_ADVICE =
  "Ask them to speak naturally for 10 to 20 seconds (anything: what they did today). Add at least 3 samples, " +
  "ideally a little apart and in different places, because a voice sounds different from room to room.";

export const SAMPLES_AT_LEAST = 3;
