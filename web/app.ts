import { art, films, palette } from "./art";
const studies = [
  "Poster reel",
  "The monthly edit",
  "Back-issue wall",
  "Long box",
  "Walk the store",
  "After closing",
  "On the shelf",
  "Server room",
];
const ids = ["cinema", "edit", "rack", "box", "walk", "scene", "objects", "systems"];
const el = <T extends HTMLElement = HTMLElement>(x: string) => document.querySelector<T>(x) as T;
const main = el("main"),
  panel = el<HTMLDialogElement>("#panel"),
  content = el("#panel section");
let selected = 0,
  index = 0,
  dispose = () => {};
const saved = new Set<number>(JSON.parse(localStorage.getItem("saved") ?? "[]"));
const count = () => {
  el("#saved").textContent = "♡ " + saved.size;
};
count();
const number = (i: number) => String(i + 1).padStart(2, "0");
function pop(html: string) {
  content.innerHTML = html;
  if (!panel.open) panel.showModal();
}
el("#menu").onclick = () =>
  pop(
    '<p class="label">Choose a study · Mock library</p>' +
      studies
        .map(
          (s, i) =>
            `<a href="#${ids[i]}" class="choice ${i === index ? "active" : ""}"><small>${number(i)}</small>${s}<em>${i < 4 ? "2D" : i < 7 ? "3D" : "DATA"}</em></a>`,
        )
        .join(""),
  );
el("#saved").onclick = () =>
  pop(
    '<p class="label">Your saved titles</p>' +
      ([...saved]
        .map((i) => `<button class="choice" data-detail="${i}">${films[i][0]} ↗</button>`)
        .join("") || "<h2>Your list is empty.</h2><p>Open a title and select Save.</p>"),
  );
function detail(i: number) {
  const [title, genre, year, blurb] = films[i];
  pop(
    `<div class="detail"><img src="${art(i, index === 2 || index === 3)}" alt=""><div><p class="label">${year} · ${genre}</p><h2>${title}</h2><p>${blurb}</p><button class="pill" data-save="${i}">${saved.has(i) ? "♥ Saved" : "♡ Save"}</button></div></div>`,
  );
}
panel.onclick = (e) => {
  const target = (e.target as HTMLElement).closest("a,button") as HTMLElement;
  if (!target) return;
  if (target.tagName === "A") panel.close();
  if (target.dataset.detail) detail(Number(target.dataset.detail));
  if (target.dataset.save) {
    const i = Number(target.dataset.save);
    if (!saved.delete(i)) saved.add(i);
    localStorage.setItem("saved", JSON.stringify([...saved]));
    count();
    detail(i);
  }
};
const mod = (n: number) => (n + films.length) % films.length;
function move(amount: number) {
  if (index === 2 || index > 3) return;
  selected = mod(selected + amount);
  paint();
}
function strip() {
  return `<div class="controls"><button data-step="-1" aria-label="Previous">←</button><span class="label">${number(selected)} &nbsp; / &nbsp; 08</span><button data-step="1" aria-label="Next">→</button></div>`;
}
function paint() {
  const [title, genre, year, blurb] = films[selected];
  main.className = ids[index];
  main.style.setProperty("--glow", palette[selected][1]);
  const reveal = `<button class="pill" data-detail="${selected}">View title ↗</button>`;
  if (index === 0) {
    main.innerHTML = `<div class="chapter label"><b></b> Now showing &nbsp; / &nbsp; Film collection</div>
 <div class="reel">${[-2, -1, 0, 1, 2]
   .map((d) => {
     const i = mod(d + selected);
     return `<button aria-label="${films[i][0]}" class="poster" style="--d:${d};--a:${Math.abs(d)}" data-${d ? "step" : "detail"}="${d || i}"><img alt="" draggable="false" src="${art(i)}"></button>`;
   })
   .join(
     "",
   )}</div><div class="info"><p class="label">${year} &nbsp; • &nbsp; ${genre}</p><h1>${title}</h1>${reveal}</div>${strip()}`;
  } else if (index === 1) {
    main.innerHTML = `<article><div><strong>THE EDIT<span> / ${number(selected)}</span></strong><p class="label">From the archive · ${genre}</p><h1>${title}</h1><p>${blurb}</p>${reveal}</div><img alt="${title}" src="${art(selected)}"></article>${strip()}`;
  } else if (index === 2) {
    main.innerHTML = `<div class="shop"><h1>BACK ISSUES!</h1><b>1996 • COLLECTOR'S WALL</b></div><div class="grid">${films.map((f, i) => `<button aria-label="${f[0]}" data-detail="${i}"><img alt="" src="${art(i, true)}"></button>`).join("")}</div>`;
  } else if (index === 3) {
    main.innerHTML = `<div class="chapter label">BOX 01 &nbsp; / &nbsp; Collector's editions</div><div class="bin">${[4, 3, 2, 1, 0].map((d) => `<button class="sleeve" style="--k:${d}" data-${d ? "step" : "detail"}="${d || selected}"><span>#${number(mod(selected + d))} · ${films[mod(selected + d)][0]}</span><img draggable="false" alt="" src="${art(mod(selected + d), true)}"></button>`).join("")}<div class="front">AFTER HOURS <b>◼</b> 001–008</div></div><input aria-label="Issue number" type="range" min="0" max="7" value="${selected}">${strip()}`;
    el<HTMLInputElement>("input").onchange = (e) => {
      selected = Number((e.target as HTMLInputElement).value);
      paint();
    };
  } else if (index === 7) {
    main.innerHTML = `<div class="chapter label">Server room &nbsp; / &nbsp; Simulated data</div><div class="racks">${["Storage", "Services", "Queue", "Failures"].map((n, i) => `<button data-unit="${i}"><strong>${n}</strong>${Array.from({ length: 7 }, (_, j) => `<i class="${i === 3 && j === 2 ? "amber" : ""}"></i>`).join("")}<span>${["1.9 TB free", "5 online", "2 active", "1 retry"][i]}</span></button>`).join("")}</div><p class="label" id="metric">Select a rack to inspect</p>`;
  }
}
let start = 0,
  dragged = false;
main.onpointerdown = (e) => {
  start = e.clientX;
  dragged = false;
};
main.onpointerup = (e) => {
  if (index > 3 || index === 2 || (e.target as HTMLElement).tagName === "INPUT") return;
  if (Math.abs(e.clientX - start) > 55) {
    dragged = true;
    move(e.clientX < start ? 1 : -1);
  }
};
main.onclick = (e) => {
  if (dragged) {
    dragged = false;
    return;
  }
  const button = (e.target as HTMLElement).closest("button");
  if (!button) return;
  if (button.dataset.step) {
    const refocus = button.matches(".controls button:focus-visible");
    move(Number(button.dataset.step));
    if (refocus) el('.controls button[data-step="' + button.dataset.step + '"]').focus();
  }
  if (button.dataset.detail) detail(Number(button.dataset.detail));
  if (button.dataset.unit)
    el("#metric").textContent = [
      "Movies 55% · Comics 20% · TV 25%",
      "Postgres · Redis · Worker · Komga · Jellyfin",
      "Inspecting episode 6 · Scanning issue 12",
      "Scan timed out · retry in 15s",
    ][Number(button.dataset.unit)];
};
window.onkeydown = (e) => {
  if (panel.open || e.target instanceof HTMLInputElement) return;
  if ((e.target as HTMLElement).matches("button") && e.key === "Enter") return;
  if (e.key === "ArrowLeft") move(-1);
  if (e.key === "ArrowRight") move(1);
};
async function route() {
  dispose();
  dispose = () => {};
  selected = 0;
  index = Math.max(0, ids.indexOf(location.hash.slice(1)));
  document.title = studies[index] + " · After Hours";
  el("#menu span").textContent = number(index) + " / 08";
  main.className = ids[index];
  if (index >= 4 && index <= 6) {
    main.innerHTML = '<p class="label">Opening the store…</p>';
    const mode = index;
    const { room } = await import("./room");
    if (index === mode) dispose = room(main, index - 4, detail);
  } else paint();
}
window.onhashchange = route;
void route();
