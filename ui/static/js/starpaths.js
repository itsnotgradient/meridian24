// Chart fix sequences for STAR plates, keyed by airport and procedure name.
// A transition key names the entry fix the STAR starts from; "" is the basic
// route. Kept as a script module so the tablet has the routes even when the
// running server was started before this table existed.
export const STAR_PATHS = {
  "IPPH/SISTA2": {
    "": ["TALIS", "SISTA", "NOONU"],
    "TALIS": ["TALIS", "SISTA", "NOONU"],
    "DINER": ["DINER", "ANTNY", "TALIS", "SISTA", "NOONU"],
    "SILVA": ["SILVA", "CAMEL", "TALIS", "SISTA", "NOONU"],
    "CAMEL": ["CAMEL", "TALIS", "SISTA", "NOONU"],
  },
  "IPPH/TALIS2": {
    "": ["TALIS", "ORG", "STRAX"],
    "TALIS": ["TALIS", "ORG", "STRAX"],
    "SILVA": ["SILVA", "CAMEL", "TALIS", "ORG", "STRAX"],
    "CAMEL": ["CAMEL", "TALIS", "ORG", "STRAX"],
    "CYRIL": ["CYRIL", "DUNKS", "TALIS", "ORG", "STRAX"],
    "DUNKS": ["DUNKS", "TALIS", "ORG", "STRAX"],
  },
  "IPPH/HONDA2": {
    "": ["HONDA", "HAIGH", "STRAX"],
    "HONDA": ["HONDA", "HAIGH", "STRAX"],
    "HAIGH": ["HAIGH", "STRAX"],
    "KOORI": ["KOORI"],
  },
  "IMLR/BUCFA1": {
    "": ["SAWPE", "BUCFA", "BLA"],
    "SAWPE": ["SAWPE", "BUCFA", "BLA"],
    "SPACE": ["SPACE", "SAWPE", "BUCFA", "BLA"],
    "BEANS": ["BEANS", "SAWPE", "BUCFA", "BLA"],
    "BUCFA": ["BUCFA", "BLA"],
    "BLA": ["BLA"],
  },
};
