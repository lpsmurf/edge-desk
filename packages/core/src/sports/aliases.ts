// World team title → Polymarket team (spec 016 T003). Names and abbreviations only, never prices.

/** A Polymarket team as listed by Gamma /teams (name, abbreviation, optional short alias). */
export interface PmTeamRef {
  name: string;
  abbreviation: string | null;
  alias: string | null;
}

/** Per Polymarket league ("nba", "cbb", ...): World team title (as World writes it) → Polymarket team. */
export type TeamAliasTable = Record<string, Record<string, PmTeamRef>>;

const t = (name: string, abbreviation: string, alias: string | null = null): PmTeamRef => ({
  name,
  abbreviation,
  alias,
});

/**
 * Hand-checked entries where the generated table could not resolve a World title on name alone
 * (different naming, e.g. "Bodoe/Glimt" ↔ "FK Bodø/Glimt", or "Alabama" naming three Polymarket teams). Each one was checked against the
 * Polymarket /teams list for the league (2026-12-04). These win over the generated table.
 */
export const HAND_TEAM_ALIASES: TeamAliasTable = {
  cbb: {
    Alabama: t("Alabama Crimson Tide", "ala"),
    California: t("California Golden Bears", "cah"),
    "Christendom Crusaders": t("Christendom College Crusaders", "chris"),
    Cornell: t("Cornell Big Red", "cornel"),
    Delaware: t("Delaware Fightin' Blue Hens", "del"),
    Illinois: t("Illinois Fighting Illini", "ill"),
    "Life University Running Eagles": t("Life Running Eagles", "lure"),
    Niagara: t("Niagara Purple Eagles", "niagra"),
    "North Carolina": t("North Carolina Tar Heels", "ncar"),
    "North Texas": t("North Texas Mean Green", "ntx"),
    "SUNY Canton Kangaroos": t("SUNY-Canton Roos", "suny"),
  },
  cfb: {
    "Jacksonville St.": t("Gamecocks", "jaxst", "Jacksonville State"),
    "Kennesaw St.": t("Owls", "kenest", "Kennesaw State"),
    "Mississippi Valley St.": t("Delta Devils", "msvlst", "Mississippi Valley State"),
    "North Dakota St.": t("Bison", "ndkst", "North Dakota State"),
    "Sacramento St.": t("Hornets", "sacst", "Sacramento State"),
  },
  ucl: {
    "Bayern Munich": t("FC Bayern München", "bay", "FC Bayern München"),
    "Bodoe/Glimt": t("FK Bodø/Glimt", "bog", "Bodo/Glimt"),
    Lens: t("Racing Club de Lens", "rcl"),
    "Slavia Prague": t("SK Slavia Praha", "slp", "Slavia Praha"),
  },
  bun: {
    "Bayern Munich": t("FC Bayern München", "bay", "Bayern"),
    "Borussia Moenchengladbach": t("Borussia Mönchengladbach", "moe", "Gladbach"),
    "FC Koeln": t("1. FC Köln", "koe", "Köln"),
  },
  lal: {
    "Athletic Bilbao": t("Athletic Club", "bil", "Athletic"),
    "Atletico Madrid": t("Club Atlético de Madrid", "mad", "Atlético"),
    "Deportivo de A Coruna": t("RC Deportivo A Coruña", "dep"),
    "Racing Santander": t("Real Racing Club", "rrc"),
  },
  fl1: {
    Troyes: t("ES Troyes AC", "tro"),
  },
};
