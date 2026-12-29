import assert from "node:assert/strict";
import test from "node:test";
import { comicListingFit } from "../packages/core/comic-intake";
import type { Title } from "../packages/core/catalog";

const title = (id: string, name: string, year: number, released: number, finished = true): Title => ({
  id,
  name,
  year,
  kind: "comic",
  aliases: [],
  released,
  finished,
});
const T = {
  uff: title("uff", "Ultimate Fantastic Four", 2004, 60),
  zombies: title("zombies", "Marvel Zombies", 2006, 5),
  zombies2: title("zombies2", "Marvel Zombies 2", 2007, 5),
  thirty: title("thirty", "30 Days of Night", 2002, 12),
  vader: title("vader", "Darth Vader", 2015, 25),
  boys: title("boys", "The Boys", 2006, 72),
  civil: title("civil", "Civil War", 2006, 7),
  young: title("young", "Young Avengers", 2005, 12),
  hawkeye: title("hawkeye", "Hawkeye", 2012, 22),
  wolverine: title("wolverine", "Wolverine", 1982, 4),
  weaponx: title("weaponx", "Wolverine: Weapon X", 2010, 16),
  monsters: title("monsters", "Monsters", 2021, 4),
  nyx: title("nyx", "NYX", 2003, 7),
  miracle: title("miracle", "Mister Miracle", 2017, 12),
  saga: title("saga", "Saga", 2012, 66, false),
};

type Expect = "accept" | "partial" | "other-work" | "wrong-year" | "no-cover";
const rows: Array<[Title, string, number[], Expect]> = [
  [T.uff, "Ultimate Fantastic Four #1 – 60 + Extras (2004-2009)", [1, 2, 3], "accept"],
  [T.uff, "Ultimate Fantastic Four Vol. 1 (TPB) (2004)", [1, 2, 3], "no-cover"],
  [T.uff, "Ultimate Fantastic Four #1 – 3 (2004)", [1, 2, 3, 4], "partial"],
  [T.uff, "Ultimate Fantastic Four #1 (2004)", [1], "accept"],
  [T.uff, "Ultimate Fantastic Four: Doom #1 (2005)", [1], "other-work"],
  [T.zombies, "Marvel Zombies #1 – 5 (2006)", [1, 2, 3], "accept"],
  [T.zombies, "Marvel Zombies 2 #1 – 5 (2007)", [1, 2, 3], "other-work"],
  [T.zombies, "Marvel Zombies Omnibus (2008)", [1, 2, 3], "accept"],
  [T.zombies, "Marvel Zombies #1 (2015)", [1], "wrong-year"],
  [T.zombies2, "Marvel Zombies 2 #1 – 5 (2007)", [1, 2, 3], "accept"],
  [T.zombies2, "Marvel Zombies #1 – 5 (2006)", [1, 2, 3], "other-work"],
  [T.thirty, "30 Days of Night (TPB) (2002)", [1, 2, 3], "no-cover"],
  [T.thirty, "30 Days of Night #1 – 12 (2002-2003)", [1, 2, 3], "accept"],
  [T.thirty, "30 Days of Night #1 (2013)", [1], "wrong-year"],
  [T.thirty, "30 Days of Night: Dark Days #1 (2003)", [1], "other-work"],
  [T.vader, "Darth Vader #1 – 25 (2015-2016)", [1, 2, 3], "accept"],
  [T.vader, "Darth Vader Vol. 2 #1 – 25 + TPBs (2017-2018)", [1, 2, 3], "wrong-year"],
  [T.vader, "Darth Vader Omnibus (2017)", [1, 2, 3], "accept"],
  [T.vader, "Darth Vader: Dark Lord of the Sith #1 (2017)", [1], "other-work"],
  [T.vader, "Darth Vader #1 (2015)", [1], "accept"],
  [T.boys, "The Boys Omnibus (2019)", [1, 2, 3], "accept"],
  [T.boys, "The Boys #1 – 72 Complete Collection (2019)", [1, 2, 3], "accept"],
  [T.boys, "The Boys #1 – 6 (2006)", [1, 2, 3], "accept"],
  [T.boys, "The Boys: Dear Becky #1 – 12 (2020) (Omnibus)", [1], "other-work"],
  [T.boys, "The Boys #1 (2006)", [1], "accept"],
  [T.boys, "The Boys #1 – 72 (2019)", [1, 2, 3], "wrong-year"],
  [T.civil, "Civil War #1 – 7 (2006-2007)", [1, 2, 3], "accept"],
  [T.civil, "Civil War (Complete Story Arc) + TPB + Extras (2006-2008)", [1, 2, 3], "accept"],
  [T.civil, "Civil War II #1 – 8 (2016) (Collection)", [1], "other-work"],
  [T.civil, "Civil War #1 (2006)", [1], "accept"],
  [T.civil, "Civil War #1 (2007)", [1], "wrong-year"],
  [T.young, "Young Avengers #1 – 12 (2005-2006)", [1, 2, 3], "accept"],
  [T.young, "Young Avengers Vol. 1 #1 – 12 (2005-2006)", [1, 2, 3], "accept"],
  [T.young, "Young Avengers Presents #1 – 6 (2008) (TPB)", [1], "other-work"],
  [T.young, "Young Avengers #1 (2013)", [1], "wrong-year"],
  [T.young, "Young Avengers #1 (2005)", [1], "accept"],
  [T.hawkeye, "Hawkeye #1 – 22 (2012-2015)", [1, 2, 3], "accept"],
  [T.hawkeye, "Hawkeye (2012) #1 – 6", [1, 2, 3], "accept"],
  [T.hawkeye, "Hawkeye (2016) #1 – 6", [1, 2, 3], "wrong-year"],
  [T.hawkeye, "Hawkeye: Freefall #1 – 5 (2020) (TPB)", [1], "other-work"],
  [T.hawkeye, "Hawkeye #1 (2012)", [1], "accept"],
  [T.wolverine, "Wolverine Weapon X (Marvel Comics Presents #72-84)", [1], "other-work"],
  [T.wolverine, "Wolverine: Origins #1 – 5 (2006)", [1], "other-work"],
  [T.wolverine, "Wolverine #1 (1982)", [1], "accept"],
  [T.weaponx, "Wolverine Weapon X #1 – 16 (2010)", [1, 2, 3], "accept"],
  [T.weaponx, "Wolverine: Weapon X (Marvel Comics Presents #72-84)", [1, 2, 3], "no-cover"],
  [T.monsters, "Monsters #1 – 4 (2021)", [1, 2, 3], "accept"],
  [T.monsters, "Monsters Unleashed #1 – 5 (2017)", [1], "other-work"],
  [T.monsters, "Monsters (2021) #1", [1], "accept"],
  [T.monsters, "Monsters #1 (2022)", [1], "wrong-year"],
  [T.nyx, "NYX #1 – 7 (2003-2005)", [1, 2, 3], "accept"],
  [T.nyx, "NYX #10 (2025)", [10], "wrong-year"],
  [T.nyx, "Nyx Vol. 2 – Family Matters (TPB) (2024)", [1], "other-work"],
  [T.nyx, "NYX #1 (2003)", [1], "accept"],
  [T.miracle, "Mister Miracle Vol. 4 #1 – 12 (2017-2018)", [1, 2, 3], "accept"],
  [T.miracle, "Mister Miracle (2017) #1 – 12", [1, 2, 3], "accept"],
  [T.miracle, "Mister Miracle Vol. 2 #1 – 28 (1988-1991)", [1], "wrong-year"],
  [T.miracle, "Mister Miracle #1 (2017)", [1], "accept"],
  [T.saga, "Saga #57 (2022)", [57], "accept"],
  [T.saga, "Saga – Compendium (2019)", [1, 2, 3], "accept"],
  [T.saga, "Saga #1 – 66 (2012-2022)", [1, 2, 3], "accept"],
  [T.saga, "Saga Deluxe #57 (2022)", [57], "other-work"],
  [T.saga, "Saga #57 (2011)", [57], "wrong-year"],
  [T.saga, "Saga #1 (2012)", [1], "accept"],
];

test("comic listing work, year and coverage table (60 realistic listings)", () => {
  assert.ok(rows.length >= 40);
  for (const [target, name, units, expected] of rows) {
    const fit = comicListingFit(target, { provider: "getcomics", ref: "/x/y/", name }, units);
    let actual: Expect;
    if (!fit.workMatch) actual = "other-work";
    else if (!fit.yearOk) actual = "wrong-year";
    else if (fit.full) actual = "accept";
    else if (fit.covered.length) actual = "partial";
    else actual = "no-cover";
    assert.equal(actual, expected, `${target.name}: ${name}`);
  }
});
