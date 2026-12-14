export const signs = [
  "NEW  ARRIVALS",
  "SCI-FI     04",
  "ADVENTURE  05",
  "VIDEO",
  "AFTER HOURS",
  "TV SERIES",
  "ANIME",
  "NEW ISSUES",
  "MANGA",
  "COMICS",
  "STAFF PICKS",
  "BACK ISSUES",
  "A – F",
  "G – L",
  "M – R",
  "S – Z",
  "AFTER HOURS",
  "STAFF ONLY",
  "REQUESTS",
  "NOW SHOWING",
  "ADVENTURE",
  "DRAMA",
  "COMICS    ▶",
  "◀    VIDEO",
];

// Order defines UV addresses in the 6 by 6 print sheet. Each key must resolve to
// its publisher record on the verified design drive. Never scan a media folder.
export const keys = [
  ..."meninblack ghostbusters ghostbustersii thefifthelement jumanji hook thekaratekid groundhogday themaskofzorro airforceone godzilla afewgoodmen"
    .split(" ")
    .map((s) => "video-" + s),
  ..."spawn-1 spawn-2 spawn-3 spawn-4 spawn-5 spawn-6 battle-chasers-1 battle-chasers-2 battle-chasers-3 savage-dragon-1 savage-dragon-2 savage-dragon-3"
    .split(" ")
    .map((s) => "comic-" + s),
  ..."9781569319208 9781569319017 9781569319048 9781421506791 9781569319307 9781421592459 9781591163275 9781974725854 9781591164418 9781421532806 9781591162223 9781421579245"
    .split(" ")
    .map((s) => "manga-" + s),
];
export type Item = {
  title: string;
  page: string;
  src: string;
  w: number;
  h: number;
  file: string;
  kind: "video" | "manga" | "comic";
  hash: string;
  details?: string;
};
