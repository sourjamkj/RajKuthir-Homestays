/** What the owner's connector is shown of a guest chat: no file contents, and ID numbers typed into a message are masked. */
const ID_NUMBERS = [
  /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, // Aadhaar
  /\b[A-Z]{5}\d{4}[A-Z]\b/gi, // PAN
  /\b[A-Z]\d{7}\b/gi, // passport
  /\b[A-Z]{3}\d{7}\b/gi, // voter ID
  /\b[A-Z]{2}[\s-]?\d{2}[\s-]?\d{11}\b/gi, // driving licence
];

export const maskIdNumbers = (text: string): string => ID_NUMBERS.reduce((out, pattern) => out.replace(pattern, "[ID number hidden]"), text);
