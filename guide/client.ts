(() => {
  const el = <T extends Element = HTMLElement>(s: string) => {
    const element = document.querySelector<T>(s);
    if (!element) throw Error(s);
    return element;
  };
  const on = (s: string, f: () => void) => (el<HTMLButtonElement>(s).onclick = f);
  const write = (s: string, t: string) => (el(s).textContent = t);
  const image = (s: string) => el<HTMLImageElement>(s);
  const number = (n: number) => String(n).padStart(2, "0");
  const scenes = [
    [
      "video",
      "Video",
      "A long view",
      "The carpet sets the direction. Keep the centre open and let the cobalt wall carry your eye past the first row.",
      "Low gondolas hold face-out cases. A yellow edge hides the fixings. Group films by primary genre. Give TV and Anime separate aisles, with anime films beside the shows.",
      "A ceiling grid spaces the light. Keep most tubes neutral and let the warm spill from Comics show the way through.",
    ],
    [
      "comics",
      "Comics",
      "Two distances",
      "Read the new-issue wall standing up. Lean in to browse the paper tabs on the white boxes. Sort by series, run year and number.",
      "Hold protective bags just above the dividers. Mix a few taped posters with framed prints. The spinner is our choice for staff picks, inspired by older newsstands.",
      "Replace the carpet with scuffed tile at the threshold. Let warm light find the oak manga shelves and the edge of the glass case.",
    ],
    [
      "staff",
      "Staff only",
      "One green screen",
      "A working navy door with a metal lever swings into a clear arc. Light leaks under the door from the back office.",
      "One desk, one CRT, one rack. Route cables through clips. Set the clock to 8:30. Leave a chair pushed to one side so you can approach the screen.",
      "Select the monitor for a flat, read-only desktop showing storage, collection, service health, queues, transfers, errors and hardware. Escape restores the doorway view.",
    ],
  ];
  const labels = ["Sightline", "Construction", "Light"];
  let room = 0,
    focusIndex = 0,
    archiveMode = false,
    department = 0,
    page = 0;
  function tabs(id: string, index: number, fn: (i: number) => void) {
    el(id)
      .querySelectorAll("button")
      .forEach((b, i) => {
        b.setAttribute("aria-pressed", String(index === i));
        b.onclick = () => fn(i);
      });
  }
  function selectRoom(i: number) {
    room = (i + 3) % 3;
    const [id, name, title, ...notes] = scenes[room];
    document.querySelectorAll<HTMLElement>(".frame").forEach((x) => {
      x.hidden = x.id !== id;
    });
    const src = image("#" + id);
    image("#sceneCopy").src = src.src;
    image("#sceneCopy").alt = src.alt;
    write("#sceneName", number(room + 1) + " / 03  " + name.toUpperCase());
    write("#roomCode", "Concept " + number(room + 1) + "  /  " + name);
    write("#roomTitle", title);
    el("#directions").innerHTML = notes
      .map(
        (n, j) =>
          "<p><b>" +
          (room === 2 ? ["Threshold", "Construction", "Interaction"] : labels)[j] +
          "</b> " +
          n +
          "</p>",
      )
      .join("");
    tabs("#scenes", room, selectRoom);
  }
  on("#next", () => selectRoom(room + 1));
  on("#previous", () => selectRoom(room - 1));
  selectRoom(0);
  type Plate = {
    title: string;
    note: string;
    src: string;
    shop: boolean;
    source: string;
    key: string;
    group: string;
    link: string;
  };
  const records: Plate[] = JSON.parse(el("#data").textContent ?? "[]");
  const dialog = el<HTMLDialogElement>("#viewer");
  function show(i: number, archive: boolean) {
    archiveMode = archive;
    const n = archive ? 24 : 3;
    focusIndex = (i + n) % n;
    const link = el<HTMLAnchorElement>("#source");
    link.hidden = !archive;
    if (archive) {
      const p = records[focusIndex + department * 24];
      image("#enlarged").src = p.src;
      image("#enlarged").alt = p.title;
      write("#plateID", p.key + " / " + p.group);
      write("#caption", p.title);
      write("#note", p.note);
      link.href = p.link;
      link.textContent = p.source + " ↗";
    } else {
      const [id, name, title, desc] = scenes[focusIndex];
      const f = image("#" + id);
      image("#enlarged").src = f.src;
      image("#enlarged").alt = f.alt;
      write("#plateID", "Concept / " + name);
      write("#caption", title);
      write("#note", desc);
    }
    dialog.classList.toggle("wide", !archive);
    write("#count", number(focusIndex + 1) + " / " + number(n));
    if (!dialog.open) dialog.showModal();
  }
  on("#expand", () => show(room, false));
  on("#roomShot", () => show(room, false));
  on("#close", () => dialog.close());
  on("#prior", () => show(focusIndex - 1, archiveMode));
  on("#later", () => show(focusIndex + 1, archiveMode));
  dialog.onkeydown = (e) => {
    if (e.key === "ArrowLeft") show(focusIndex - 1, archiveMode);
    if (e.key === "ArrowRight") show(focusIndex + 1, archiveMode);
  };
  dialog.onclick = (e) => {
    if (e.target === dialog) dialog.close();
  };
  function archive(d: number, p = 0) {
    department = d;
    page = (p + 4) % 4;
    tabs("#filters", d, archive);
    write(
      "#evidence",
      d
        ? "Rocket Comics, Burlington, North Carolina. The owner’s album begins with the 1991 opening and follows several expansions. Later snapshots have no individual dates. Look for the same wall at different stages."
        : "Billboard’s 1991 tour documents the store layout. Blockbuster’s 1999 annual report supplies period print and product references. Four later plates show how the look carried into 2000–01.",
    );
    const results = el("#plates");
    results.replaceChildren();
    records.slice(d * 24 + page * 6, d * 24 + page * 6 + 6).forEach((r, j) => {
      const b = document.createElement("button");
      b.innerHTML =
        '<img alt=""><span class="mono">' +
        r.key +
        " &nbsp; / &nbsp; " +
        r.group +
        "</span><strong>" +
        r.title +
        " ↗</strong><p>" +
        r.note +
        "</p>";
      const pic = b.querySelector("img");
      if (pic) pic.src = r.src;
      b.onclick = () => show(page * 6 + j, true);
      results.append(b);
    });
    write("#page", "Sheet " + (page + 1) + " / 4");
  }
  archive(0);
  function turn(direction: number) {
    archive(department, page + direction);
    el("#filters").scrollIntoView({ block: "start" });
  }
  on("#pageBack", () => turn(-1));
  on("#pageNext", () => turn(1));
  el(".colors").innerHTML = [
    ["182D74", "Cobalt"],
    ["FFCA39", "Shelf yellow"],
    ["C03827", "Poster red"],
    ["F7E6C5", "Paper"],
    ["232723", "Ink"],
    ["19685F", "CRT green"],
  ]
    .map(
      ([hex, t]) =>
        '<div style="background:#' +
        hex +
        ";color:" +
        (["FFCA39", "F7E6C5"].includes(hex) ? "#181815" : "white") +
        '">' +
        t +
        "<span>#" +
        hex +
        "</span></div>",
    )
    .join("");
  const samples = [
    ["Carpet", "Navy loop pile with scattered print. Flatten the fibres along turns. Roughness 0.90."],
    ["Laminate", "Yellow ABS edge band over cream board. Ease corners by 2 mm. Roughness 0.36."],
    ["VCT tile", "305 mm square tile, fine aggregate and off-white seams. Roughness 0.58."],
    ["Box board", "Expose fluting at the handhold. Let paper crease at folds. Roughness 0.82."],
    ["Painted wire", "Black powder coat with slim rubbed highlights. Roughness 0.38."],
    ["Brushed metal", "Fine lines along the handle. Metalness 1.0 on exposed alloy. Roughness 0.32."],
  ];
  el(".samples").innerHTML = samples
    .map(
      ([m, t], i) =>
        '<div><div class="texture t' + i + '"></div><h4>' + m + "</h4><p>" + t + "</p></div>",
    )
    .join("");
  const seal = el<HTMLButtonElement>("#seal");
  let angle = 0;
  function shine(a: number) {
    angle = a;
    seal.style.setProperty("--tilt", a + "deg");
  }
  seal.onpointermove = (e) => {
    const r = seal.getBoundingClientRect();
    shine(((e.clientX - r.left) / r.width - 0.5) * 65);
  };
  seal.onclick = () => shine(angle > 0 ? -24 : 24);
  const packages = [
    [
      "Midnight Test Pattern",
      "Movie / 2026",
      "135 × 190 × 14 mm",
      "Mold the hinge, lock seam and clear sleeve separately. Add a folded insert under the plastic.",
      "The last transmission",
      "A signal arrives at a drive-in after the last car has left.",
      "06 SEC · TEST CLIP",
      "EN + ES-MX CAPTIONS",
      "One case per film or season. Print owned episode ranges and mark partial seasons explicitly.",
    ],
    [
      "Tide Ledger",
      "Vol. 01",
      "127 × 190.5 × ~18 mm",
      "Right-bound paperback. Print the volume on a curved spine. Flare the jacket just beyond the page block.",
      "Three tides",
      "A harbor apprentice finds a year of missing entries in the night ledger.",
      "CHAPTERS 1–3",
      "ENGLISH EDITION",
      "Use measured edition thickness where available. A thick omnibus may reach 33 mm. Label loose chapters as a collection until a volume is verified.",
    ],
    [
      "Signal Harbor",
      "No. 01",
      "168.3 × 260.4 × ~2 mm",
      "A soft folded edge, two staples and a thin sheaf. Add a separate clear bag and white board on the collector wall.",
      "Join the night shift!",
      "Collect the Signal Harbor run. Find the next issue behind the S divider.",
      "ISSUE 01 · FIRST RUN",
      "STORY / AFTER HOURS",
      "Treat the back like a full-page house ad. Preserve space for creator credits, story arc and reading order. Never invent a variant.",
    ],
  ];
  function object(i: number) {
    const [name, edition, size, make, tag, plot, a, b, rule] = packages[i];
    el("#spreadArt").className = "pkg" + i;
    const front =
      '<div class="front"><span>' +
      edition +
      "</span><strong>" +
      name +
      '</strong><div class="sun"></div><div class="hills"></div><b>AH / 0' +
      (i + 1) +
      "</b></div>";
    const spine = '<div class="spine">' + (i === 2 ? "" : name + " · " + edition) + "</div>";
    const back =
      '<div class="back"><strong>' +
      tag +
      "</strong><p>" +
      plot +
      "</p><b>" +
      a +
      "<br>" +
      b +
      "</b><i></i></div>";
    el("#spreadArt").innerHTML = i === 1 ? front + spine + back : back + spine + front;
    el("#spec").innerHTML =
      "<small>Print dummy &nbsp; / &nbsp; 0" +
      (i + 1) +
      "</small><h3>" +
      size +
      "</h3><p>" +
      make +
      "</p><p>" +
      rule +
      '</p><span class="mono">' +
      (i === 1 ? "Front · Spine · Back" : i === 2 ? "Back · Fold · Front" : "Back · Spine · Front") +
      "</span>";
    tabs("#formats", i, object);
  }
  object(0);
  const routes = [
    [
      "M537 501V361H484V240",
      484,
      240,
      "From the entrance, pass the directory on your left. Turn left after Anime and look for the yellow 04 sign. The cases face the main aisle.",
    ],
    [
      "M537 501V409H674",
      674,
      409,
      "Turn right at the spinner. The back-issue tables sit between the spinner and the new-issue wall. Use the paper tabs to find the run.",
    ],
    [
      "M537 501V191H640V110H698",
      698,
      110,
      "Follow the central aisle past the comic racks. Open the staff door and approach the single desk to the right.",
    ],
    [
      "M537 501V192H883V271",
      883,
      271,
      "At 85% usable capacity, extend the cross aisle into a new bay. Open a gap in the east wall, repeat the light grid and maintain the existing aisle numbers. Add a wing once the bays fill.",
    ],
  ];
  function route(i: number) {
    const [d, x, y, copy] = routes[i];
    el("#route").setAttribute("d", String(d));
    el("#end").setAttribute("cx", String(x));
    el("#end").setAttribute("cy", String(y));
    el("#wing").toggleAttribute("hidden", i !== 3);
    write("#routeCopy", String(copy));
    tabs("#routes", i, route);
  }
  route(0);
  const boards = [
    [
      "PC",
      "Enter",
      "WASD",
      "Point + E",
      "Click once for mouse look. Start at 2.2 m/s with a 20 ms smoothing half-life. Test diagonal travel at 30, 60 and 120 FPS. Escape releases the pointer.",
    ],
    [
      "iPad",
      "Left thumb",
      "Right drag",
      "Tap cover",
      "Walk while turning. Lifting either thumb must leave the other in control. Keep 44 px targets clear of the edges. Test both orientations on the A20 Pro.",
    ],
    [
      "Shelf",
      "Lift",
      "Flip + zoom",
      "Replace",
      "Pick up a single, turn it to see the back and pinch to inspect the ink. Restore the same divider, eye line and shelf slot on return.",
    ],
    [
      "Counter",
      "Look up",
      "Confirm",
      "Check status",
      "Show title, year and missing units before confirming. Track the request on the counter terminal. Source approval and transfers stay in existing controls.",
    ],
  ];
  // Three beats per input path. Keep diagrams readable without a mouse or animation.
  const diagrams = [
    [
      '<path d="M15 48V10H36V48M52 48V10H73V48M40 31H48"/><path d="M44 54V14l-6 8m6-8 6 8" stroke="#c03827"/>',
      '<rect x="32" y="5" width="20" height="20"/><path d="M35 13l4 7 3-7 3 7 4-7M8 30h68v20H8zM31 30v20m22-20v20M13 40h10m-6-4-4 4 4 4m53-4H60m6-4 4 4-4 4M42 34v12l-5-5m5 5 5-5"/>',
      '<rect x="23" y="7" width="38" height="45" rx="3"/><circle cx="42" cy="29" r="10"/><path d="M42 16v8m0 10v8m-13-13h8m10 0h8" stroke="#c03827"/>',
    ],
    [
      '<rect x="4" y="6" width="76" height="47" rx="6"/><circle cx="21" cy="38" r="10"/><circle cx="23" cy="34" r="4" fill="#c03827"/><path d="M21 25V11l-4 6m4-6 4 6"/>',
      '<rect x="4" y="6" width="76" height="47" rx="6"/><circle cx="21" cy="38" r="9"/><circle cx="57" cy="32" r="5" fill="#c03827"/><path d="M50 19h23l-6-5m6 5-6 5"/>',
      '<rect x="4" y="6" width="76" height="47" rx="6"/><path d="M15 42V18h48v24zM31 18v24M47 18v24"/><circle cx="55" cy="30" r="11" stroke="#c03827"/><circle cx="55" cy="30" r="3" fill="#c03827"/>',
    ],
    [
      '<path d="M8 29h21v19h26V29h21v21H8zM11 29V15h15v14m32 0V15h15v14"/><path d="M32 39h20V12H32zM42 28V3l-4 5m4-5 4 5" stroke="#c03827"/>',
      '<path d="M31 9l22-5v44l-22 6zM36 19l12-3m-12 9 12-3"/><path d="M21 16C-26 36 99 43 65 19l5 10m-5-10 11 1" stroke="#c03827"/>',
      '<path d="M8 27h68v23H8zM12 27V11h60v16M32 11v16M52 11v16"/><path d="M42 6v31l-5-6m5 6 5-6" stroke="#c03827"/>',
    ],
    [
      '<rect x="9" y="5" width="66" height="40" rx="4"/><path d="M43 46v6M27 53h32"/><circle cx="37" cy="22" r="8"/><path d="M43 28l10 10" stroke="#c03827"/>',
      '<rect x="17" y="5" width="50" height="47"/><path d="M24 14h36M24 21h26M24 28h17"/><path d="M36 39l5 5 12-13" stroke="#198069"/>',
      '<rect x="9" y="5" width="66" height="40" rx="4"/><path d="M43 46v6M27 53h32M19 16h27M19 22h17M19 30h44v7H19z"/><path d="M21 33.5h26" stroke="#198069" stroke-width="5"/>',
    ],
  ];
  const cell = (text: string, shot: string) =>
    '<b><svg viewBox="0 0 84 58" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
    shot +
    "</svg>" +
    text +
    "</b>";
  el("#boards").innerHTML = boards
    .map(
      ([title, a, b, c, copy], i) =>
        "<div><small>0" +
        (i + 1) +
        " / " +
        title +
        '</small><div class="steps">' +
        [a, b, c].map((t, j) => cell(t, diagrams[i][j])).join(" → ") +
        "</div><p>" +
        copy +
        "</p></div>",
    )
    .join("");
  const notes = el<HTMLTextAreaElement>("#notes");
  const copy = el<HTMLButtonElement>("#copy");
  notes.oninput = () => write("#feedback", "");
  copy.onclick = async () => {
    const draft = notes.value;
    write("#feedback", "");
    if (!draft.trim()) {
      notes.focus();
      return;
    }
    copy.disabled = true;
    try {
      await navigator.clipboard.writeText(draft);
      if (notes.value === draft) write("#feedback", "Copied");
    } catch {
      if (notes.value === draft) {
        notes.focus();
        notes.select();
        write("#feedback", "Text selected. Use Copy.");
      }
    } finally {
      copy.disabled = false;
    }
  };
  for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href^="https:"]')) {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  }
})();
