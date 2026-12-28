// Chart fix sequences for SID plates, keyed by airport and procedure name.
// A transition key names the fix the SID ends on; "" is the basic SID route.
// Kept as a script module so the tablet has the routes even when the running
// server was started before this table existed.
export const SID_PATHS = {
  "IRFD/DARRK3": {
    "": ["DARRK"],
    "DARRK": ["DARRK"],
    "SPACE": ["DARRK", "BEANS", "RIZIN", "SPACE"],
    "SEEKS": ["DARRK", "DINTY", "SEEKS"],
    "ALOHA": ["DARRK", "ALOHA"],
  },
  "IRFD/KENED2": {
    "": ["KUNAV", "KENED"],
    "KENED": ["KUNAV", "KENED"],
    "RENDR": ["KUNAV", "KENED", "WELSH", "RENDR"],
    "JOOPY": ["KUNAV", "KENED", "WELSH", "PROBE", "JOOPY"],
    "DINER": ["KUNAV", "KENED", "INDEX", "NKITA", "DINER"],
    "WELSH": ["KUNAV", "KENED", "WELSH"],
  },
  "IRFD/LOGAN4": {
    "": ["QURAN", "EXMOR", "LOGAN"],
    "LOGAN": ["QURAN", "EXMOR", "LOGAN"],
    "RENDR": ["QURAN", "EXMOR", "LOGAN", "SKYDV", "BUCFA", "WELSH", "RENDR"],
    "DINER": ["QURAN", "EXMOR", "LOGAN", "SKYDV", "BUCFA", "WELSH", "MDWAY", "DINER"],
    "WELSH": ["QURAN", "EXMOR", "LOGAN", "SKYDV", "BUCFA", "WELSH"],
  },
  "IRFD/OSHNN1": {
    "": ["OSHNN"],
    "OSHNN": ["OSHNN"],
    "GRASS": ["OSHNN", "CAHIL", "ZOOMM", "JAMSI", "PMPKN", "GRASS"],
    "CYRIL": ["OSHNN", "CAHIL", "ZOOMM", "SEBBY", "ATPEV", "ARCUS", "OCEEN", "GOOSE", "CYRIL"],
    "SILVA": ["OSHNN", "CAHIL", "ZOOMM", "SEBBY", "ATPEV", "ARCUS", "OCEEN", "SILVA"],
  },
  "IRFD/TRAINING1": {
    "": ["HAYNK", "TRN"],
    "TRN": ["HAYNK", "TRN"],
    "GRASS": ["HAYNK", "TRN", "GODLU", "JAMSI", "GRASS"],
    "CYRIL": ["HAYNK", "TRN", "GODLU", "JAMSI", "ATPEV", "OCEEN", "CYRIL"],
    "SILVA": ["HAYNK", "TRN", "GODLU", "JAMSI", "ATPEV", "OCEEN", "SILVA"],
  },
  "IRFD/WNNDY3": {
    "": ["MJSTY", "WNNDY"],
    "WNNDY": ["MJSTY", "WNNDY"],
    "NARXX": ["MJSTY", "WNNDY", "GREEK", "NARXX"],
    "GREEK": ["MJSTY", "WNNDY", "GREEK"],
    "SILVA": ["MJSTY", "WNNDY", "OCEEN", "SILVA"],
  },
  "ITKO/ASTRO1": {
    "": ["ASTRO"],
    "ASTRO": ["ASTRO"],
    "BLANK": ["ASTRO", "GULEG", "BLANK"],
    "PROBE": ["ASTRO", "PIPER", "PROBE"],
    "ONDER": ["ASTRO", "PIPER", "ONDER"],
    "DINER": ["ASTRO", "PIPER", "ONDER", "DINER"],
  },
  "IMLR/BEANS3": {
    "": ["BEANS"],
    "BEANS": ["BEANS"],
    "SPACE": ["BEANS", "SPACE"],
    "SEEKS": ["BEANS", "SEEKS"],
  },
  "IPPH/DINER2": {
    "": ["TALIS", "ANTNY", "DINER"],
    "DINER": ["TALIS", "ANTNY", "DINER"],
    "NOONU": ["NOONU", "TALIS", "ANTNY", "DINER"],
  },
};
