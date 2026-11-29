// The ASK website, for the few things only a browser does (recording a voice sample for the People screen). The phone
// app opens it in the phone's browser; the website itself never needs this.
const DEFAULT_WEBSITE = "https://ask-app-tau.vercel.app";

export function websiteUrl(path = ""): string {
  const configured = (process.env.EXPO_PUBLIC_WEBSITE_URL ?? "").replace(/\/+$/, "");
  return `${configured || DEFAULT_WEBSITE}${path}`;
}
