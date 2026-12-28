// The airline behind a callsign.
//
// A flight files three letters and a number - SWA4944 - and the three letters
// are the operator's ICAO designator. The list is the one the game's bot knows,
// so the sheet names the company the controller is talking to rather than
// leaving the pilot with a code. The radio word (SOUTHWEST) is the same code
// said aloud; the registered name is what a passenger would read on the ticket.

export const AIRLINES = {
  AAL: { telephony: "AMERICAN", name: "AMERICAN AIRLINES INC." },
  SWA: { telephony: "SOUTHWEST", name: "SOUTHWEST AIRLINES CO. (SAN ANTONIO, TX)" },
  UAL: { telephony: "UNITED", name: "UNITED AIRLINES, INC. (CHICAGO, IL)" },
  DAL: { telephony: "DELTA", name: "DELTA AIR LINES, INC." },
  SKW: { telephony: "SKYWEST", name: "SKY WEST AVIATION, INC. (ST. GEORGE, UT)" },
  JBU: { telephony: "JETBLUE", name: "JETBLUE AIRWAYS CORPORATION (NEW YORK, NY)" },
  ASA: { telephony: "ALASKA", name: "ALASKA AIRLINES INC." },
  IGO: { telephony: "IFLY", name: "INTERGLOBE AVIATION PRIVATE LTD (T/A INDIGO)" },
  FFT: { telephony: "FRONTIER FLIGHT", name: "FRONTIER AIRLINES, INC. (DENVER, CO)" },
  ENY: { telephony: "ENVOY", name: "ENVOY AIR INC." },
  RPA: { telephony: "BRICKYARD", name: "REPUBLIC AIRLINES, INC. (INDIANAPOLIS, IN)" },
  ANA: { telephony: "ALL NIPPON", name: "ALL NIPPON AIRWAYS CO., LTD." },
  QTR: { telephony: "QATARI", name: "QATAR AIRWAYS GROUP Q.C.S.C." },
  ACA: { telephony: "AIR CANADA", name: "AIR CANADA" },
  THY: { telephony: "TURKISH", name: "TURK HAVA YOLLARI (TURKISH AIRLINES CO.)" },
  JIA: { telephony: "BLUE STREAK", name: "PSA AIRLINES" },
  FDX: { telephony: "FEDEX", name: "FEDERAL EXPRESS CORPORATION" },
  EDV: { telephony: "ENDEAVOR", name: "ENDEAVOR AIR" },
  JAL: { telephony: "JAPANAIR", name: "JAPAN AIRLINES CO., LTD" },
  EJA: { telephony: "EXECJET", name: "NETJETS AVIATION, INC. (COLUMBUS, OH)" },
  WJA: { telephony: "WESTJET", name: "WESTJET AIRLINES LTD" },
  AAY: { telephony: "ALLEGIANT", name: "ALLEGIANT AIR, INC. (FRESNO, CA)" },
  UAE: { telephony: "EMIRATES", name: "EMIRATES" },
  AIC: { telephony: "AIRINDIA", name: "AIR INDIA LIMITED" },
  VOZ: { telephony: "VELOCITY", name: "VIRGIN AUSTRALIA" },
  CSN: { telephony: "CHINA SOUTHERN", name: "CHINA SOUTHERN AIRLINES" },
  CPA: { telephony: "CATHAY", name: "CATHAY PACIFIC AIRWAYS LTD." },
  KAL: { telephony: "KOREANAIR", name: "KOREAN AIR LINES CO., LTD." },
  ANZ: { telephony: "NEW ZEALAND", name: "AIR NEW ZEALAND LTD" },
  PGT: { telephony: "SUNTURK", name: "PEGASUS HAVA TASIMACILIGI A.S. (PEGASUS)" },
  BAW: { telephony: "SPEEDBIRD", name: "BRITISH AIRWAYS" },
  POE: { telephony: "PORTER AIR", name: "PORTER AIRLINES (CANADA) LIMITED" },
  UPS: { telephony: "UPS", name: "UNITED PARCEL SERVICE COMPANY, (LOUISVILLE, KY)" },
  ETD: { telephony: "ETIHAD", name: "ETIHAD AIRWAYS" },
  VOI: { telephony: "VOLARIS", name: "CONCESIONARIA VUELA COMPANIA DE AVIACION, S.A. DE C.V." },
  CCA: { telephony: "AIR CHINA", name: "AIR CHINA" },
  MXY: { telephony: "MOXY", name: "BREEZE AIRWAYS" },
  JST: { telephony: "JETSTAR", name: "JETSTAR AIRWAYS PTY. LTD" },
  EVA: { telephony: "EVA", name: "EVA AIRWAYS CORPORATION" },
  ERU: { telephony: "RIDDLE", name: "EMBRY-RIDDLE AERONAUTICAL UNIVERSITY" },
  QLK: { telephony: "Q LINK", name: "QANTASLINK" },
  SIA: { telephony: "SINGAPORE", name: "SINGAPORE AIRLINES LIMITED" },
  QFA: { telephony: "QANTAS", name: "QANTAS AIRWAYS LIMITED" },
  CES: { telephony: "CHINA EASTERN", name: "CHINA EASTERN AIRLINES" },
  ROU: { telephony: "ROUGE", name: "AIR CANADA ROUGE" },
  AFR: { telephony: "AIRFRANS", name: "AIR FRANCE" },
  JZA: { telephony: "JAZZ", name: "JAZZ AVIATION LP" },
  AXM: { telephony: "RED CAP", name: "AIRASIA SDN BHD" },
  AXB: { telephony: "EXPRESS INDIA", name: "AIR INDIA EXPRESS" },
  PDT: { telephony: "PIEDMONT", name: "PIEDMONT AIRLINES, INC." },
  DLH: { telephony: "LUFTHANSA", name: "DEUTSCHE LUFTHANSA, AG, KOELN" },
  AZU: { telephony: "AZUL", name: "AZUL LINHAS AEREAS BRASILEIRAS S/A" },
  AMX: { telephony: "AEROMEXICO", name: "AEROVIAS DE MEXICO, S.A. DE C.V." },
  THA: { telephony: "THAI", name: "THAI AIRWAYS INTERNATIONAL LTD." },
  AVA: { telephony: "AVIANCA", name: "AEROVIAS DEL CONTINENTE AMERICANO S.A." },
  VIV: { telephony: "AEROENLACES", name: "AEROENLACES NACIONALES, S.A. DE C.V." },
  NDU: { telephony: "SIOUX", name: "UNIVERSITY OF NORTH DAKOTA (GRAND FORKS, ND)" },
  QXE: { telephony: "HORIZON AIR", name: "HORIZON AIR INDUSTRIES, INC." },
  JJA: { telephony: "JEJU AIR", name: "JEJU AIR" },
  LXJ: { telephony: "FLEXJET", name: "FLEXJET LLC (RICHARDSON, TX)" },
  CAL: { telephony: "DYNASTY", name: "CHINA AIRLINES" },
  GTI: { telephony: "GIANT", name: "ATLAS AIR, INC. (JAMAICA, NY)" },
  CMP: { telephony: "COPA", name: "COMPANIA PANAMENA DE AVIACION, S.A." },
  MAS: { telephony: "MALAYSIAN", name: "MALAYSIA AIRLINES BERHAD" },
  TAM: { telephony: "TAM", name: "TAM - LINHAS AEREAS S.A." },
  ABY: { telephony: "ARABIA", name: "AIR ARABIA" },
  CEB: { telephony: "CEBU AIR", name: "CEBU PACIFIC AIR" },
  ARG: { telephony: "ARGENTINA", name: "AEROLINEAS ARGENTINAS" },
  VIR: { telephony: "VIRGIN", name: "VIRGIN ATLANTIC" },
  SXS: { telephony: "SUNEXPRESS", name: "GUNES EKSPRES HAVACILIK A.S. (SUNEXPRESS)" },
  SWR: { telephony: "SWISS", name: "SWISS INTERNATIONAL AIR LINES LTD." },
  FDB: { telephony: "SKY DUBAI", name: "FLYDUBAI" },
  ETH: { telephony: "ETHIOPIAN", name: "ETHIOPIAN AIRLINES CORPORATION" },
  CHH: { telephony: "HAINAN", name: "HAINAN AIRLINES HOLDING CO., LTD." },
  TGW: { telephony: "SCOOTER", name: "SCOOT PTE. LTD." },
  VAR: {
    telephony: "VARNEY",
    name: "WESTWIND SCHOOL OF AERONAUTICS, PHOENIX, LLC, DBA UNITED AVIATE ACADEMY",
  },
  GLO: { telephony: "GOL TRANSPORTE", name: "GOL LINHAS AEREAS S.A." },
  AIQ: { telephony: "THAI ASIA", name: "THAI AIR ASIA CO., LTD" },
  TKJ: { telephony: "ANATOLIA", name: "AJET HAVA TASIMACILIGI ANONIM SIRKETI" },
  SCX: {
    telephony: "SUN COUNTRY",
    name: "MN AIRLINES, LLC, D/B/A SUN COUNTRY AIRLINES (MENDOTA HEIGHTS, MN)",
  },
  APJ: { telephony: "AIR PEACH", name: "PEACH AVIATION LIMITED" },
  TWB: { telephony: "TEEWAY", name: "T'WAY AIR CO., LTD" },
  HKE: { telephony: "HONGKONG SHUTTLE", name: "HONG KONG EXPRESS AIRWAYS LTD" },
  JSX: { telephony: "BIGSTRIPE", name: "DELUX PUBLIC CHARTER LLC" },
  WEN: { telephony: "ENCORE", name: "WESTJET ENCORE" },
  TCF: { telephony: "TECH FLIGHT", name: "FLORIDA INSTITUTE OF TECHNOLOGY" },
  KLM: { telephony: "KLM", name: "KLM ROYAL DUTCH AIRLINES" },
  SVA: { telephony: "SAUDIA", name: "SAUDI ARABIAN AIRLINES" },
  MSR: { telephony: "EGYPTAIR", name: "EGYPT AIR" },
  CKS: { telephony: "CONNIE", name: "KALITTA AIR, LLC (YPSILANTI, MI)" },
  VTM: { telephony: "AERONAVES TSM", name: "AERONAVES TSM, S.A. DE C.V." },
  FIN: { telephony: "FINNAIR", name: "FINNAIR OYJ" },
  RAM: {
    telephony: "ROYALAIR MAROC",
    name: "ROYAL AIR MAROC - COMPAGNIE NATIONALE DE TRANSPORTS AERIENS",
  },
  CSZ: { telephony: "SHENZHEN AIR", name: "SHENZHEN AIRLINES" },
  ICE: { telephony: "ICEAIR", name: "ICELANDAIR" },
  SKY: { telephony: "SKYMARK", name: "SKYMARK AIRLINES INC." },
  JNA: { telephony: "JIN AIR", name: "JIN AIR CO., LTD" },
  FLE: { telephony: "FLAIR", name: "FLAIR AIRLINES LTD" },
  IBE: {
    telephony: "IBERIA",
    name: "IBERIA - LINEAS AEREAS DE ESPANA, SOCIEDAD ANONIMA OPERADORA",
  },
  // The airlines whose banners the strip carries, where the game's own list
  // had no entry: a callsign the feed spells with one of these codes now names
  // its company too.
  AEE: { telephony: "AEGEAN", name: "AEGEAN AIRLINES S.A." },
  EIN: { telephony: "SHAMROCK", name: "AER LINGUS" },
  AFL: { telephony: "AEROFLOT", name: "AEROFLOT RUSSIAN AIRLINES" },
  BTI: { telephony: "AIR BALTIC", name: "AIR BALTIC CORPORATION A.S." },
  AAR: { telephony: "ASIANA", name: "ASIANA AIRLINES, INC." },
  CFG: { telephony: "CONDOR", name: "CONDOR FLUGDIENST GMBH" },
  DHK: { telephony: "WORLD EXPRESS", name: "DHL AIR LTD" },
  EZY: { telephony: "EASY", name: "EASYJET AIRLINE COMPANY LTD" },
  BEE: { telephony: "JERSEY", name: "FLYBE LIMITED" },
  ITY: { telephony: "ITA", name: "ITALIA TRASPORTO AEREO S.P.A." },
  ICE: { telephony: "ICEAIR", name: "ICELANDAIR" },
  EXS: { telephony: "CHANNEX", name: "JET2.COM LTD" },
  JST: { telephony: "JETSTAR", name: "JETSTAR AIRWAYS PTY LTD" },
  LAN: { telephony: "LAN", name: "LATAM AIRLINES GROUP" },
  LOT: { telephony: "LOT", name: "LOT POLISH AIRLINES" },
  PAA: { telephony: "CLIPPER", name: "PAN AMERICAN WORLD AIRWAYS" },
  PAL: { telephony: "PHILIPPINE", name: "PHILIPPINE AIRLINES, INC." },
  RYR: { telephony: "RYANAIR", name: "RYANAIR DESIGNATED ACTIVITY COMPANY" },
  SAS: { telephony: "SCANDINAVIAN", name: "SCANDINAVIAN AIRLINES SYSTEM" },
  NKS: { telephony: "SPIRIT WINGS", name: "SPIRIT AIRLINES, INC." },
  TAP: { telephony: "AIR PORTUGAL", name: "TAP - TRANSPORTES AEREOS PORTUGUESES" },
  TOM: { telephony: "TOMJET", name: "TUI AIRWAYS LIMITED" },
  VLG: { telephony: "VUELING", name: "VUELING AIRLINES S.A." },
  WZZ: { telephony: "WIZZ AIR", name: "WIZZ AIR HUNGARY LTD" },
  NYT: { telephony: "YETI AIRLINES", name: "YETI AIRLINES PVT. LTD" },
  // The special liveries and older cargo markings the game can still spawn,
  // each with the radio word its callsign is spoken as.
  WAD: { telephony: "VULCAN", name: "WADDINGTON FTU (VULCAN)" },
  BGA: {
    telephony: "SUPER TRANSPORT",
    name: "AIRBUS TRANSPORT INTERNATIONAL (SUPER TRANSPORT)",
  },
  DHV: { telephony: "WORLDSTAR", name: "DHL AVIATION (PTY) LTD (WORLDSTAR)" },
  GPG: { telephony: "GOLF PAPA GOLF", name: "PTFS CARAVAN BLIMP (GOLF PAPA GOLF)" },
  ADB: { telephony: "ANTONOV BUREAU", name: "ANTONOV COMPANY (ANTONOV BUREAU)" },
  BRO: { telephony: "BROADSWORD", name: "2 EXCEL AVIATION LTD (BROADSWORD)" },
  PTC: {
    telephony: "STAFFBOI",
    name: "PILOT TRAINING COLLEGE STAFF LIVERY (STAFFBOI)",
  },
  TCX: { telephony: "KESTREL", name: "THOMAS COOK AIRLINES" },
  // Airline subsidiaries and partner airlines from the ATC24 callsign guide.
  GJS: { telephony: "LINDBERGH", name: "GOJET AIRLINES" },
  ASH: { telephony: "AIR SHUTTLE", name: "MESA AIRLINES" },
  AWI: { telephony: "WISCONSIN", name: "AIR WISCONSIN" },
  WMT: { telephony: "WIZZ MALTA", name: "WIZZ AIR MALTA" },
  WUK: { telephony: "WIZZ GO", name: "WIZZ AIR UK" },
  WVL: { telephony: "WIZZAIR BULGARIA", name: "WIZZ AIR BULGARIA" },
  WAU: { telephony: "WIZZAIR UKRAINE", name: "WIZZ AIR UKRAINE" },
  WAZ: { telephony: "WIZZ SKY", name: "WIZZ AIR ABU DHABI" },
  EJU: { telephony: "ALPINE", name: "EASYJET EUROPE" },
  EZS: { telephony: "TOPSWISS", name: "EASYJET SWITZERLAND" },
  RUK: { telephony: "BLUE MAX", name: "RYANAIR UK" },
  MAY: { telephony: "BLUE MED", name: "MALTA AIR" },
  RYS: { telephony: "MAGIC SUN", name: "BUZZ" },
  JAF: { telephony: "BEAUTY", name: "TUI FLY BELGIUM" },
  TFL: { telephony: "ORANGE", name: "TUI FLY NETHERLANDS" },
  TUI: { telephony: "TUI JET", name: "TUI FLY DEUTSCHLAND" },
  BLX: { telephony: "BLUESCAN", name: "TUI FLY NORDIC" },
  BCS: { telephony: "POSTMAN", name: "EUROPEAN AIR TRANSPORT LEIPZIG" },
  DAE: { telephony: "YELLOW", name: "DHL AERO EXPRESO" },
  DHX: { telephony: "DILMUN", name: "DHL INTERNATIONAL AVIATION ME" },
  BDA: { telephony: "BLUE DART", name: "BLUE DART AVIATION" },
  BOX: { telephony: "GERMAN CARGO", name: "AEROLOGIC" },
  TMN: { telephony: "TASMAN", name: "TASMAN CARGO AIRLINES" },
  PAC: { telephony: "POLAR", name: "POLAR AIR CARGO" },
  IBS: { telephony: "IBEREXPRESS", name: "IBERIA EXPRESS" },
  ANE: { telephony: "AIR NOSTRUM", name: "AIR NOSTRUM" },
  LHX: { telephony: "CITY AIR", name: "LUFTHANSA CITY AIRLINES" },
  CLH: { telephony: "HANSALINE", name: "LUFTHANSA CITYLINE" },
  AUB: { telephony: "AUGSBURG-AIR", name: "AUGSBURG AIRWAYS" },
  KIS: { telephony: "CONTACT AIR", name: "CONTACT AIR" },
  GEC: { telephony: "LUFTHANSA CARGO", name: "LUFTHANSA CARGO" },
  NWK: { telephony: "NET-LINK", name: "NETWORK AVIATION" },
  EUK: { telephony: "GREEN FLIGHT", name: "AER LINGUS UK" },
  EAI: { telephony: "GEMSTONE", name: "EMERALD AIRLINES" },
  EAG: { telephony: "EMERALD CITY", name: "EMERALD AIRLINES UK" },
  STK: { telephony: "STOBART", name: "STOBART AIR" },
  KLC: { telephony: "CITY", name: "KLM CITYHOPPER" },
  UKA: { telephony: "UKAY", name: "KLM UK" },
  AXL: { telephony: "EXEL COMMUTER", name: "AIR EXEL" },
  SRQ: { telephony: "BLUE JAY", name: "CEBGO" },
  QAF: { telephony: "AMIRI", name: "QATAR AMIRI FLIGHT" },
  ACT: { telephony: "CANADA TANGO", name: "AIR CANADA TANGO" },
  THD: { telephony: "THAI SMILE", name: "THAI SMILE" },
  SVS: { telephony: "DISCOVER", name: "SAS LINK" },
  CNO: { telephony: "SCANOR", name: "SAS BRAATHENS" },
  ACN: { telephony: "AZUL CONECTA", name: "AZUL CONECTA" },
  HOP: { telephony: "AIR HOP", name: "AIR FRANCE HOP" },
  RLA: { telephony: "AIRLINAIR", name: "AIRLINAIR" },
  BZH: { telephony: "BRITAIR", name: "BRIT AIR" },
  RAE: { telephony: "REGIONAL", name: "REGIONAL" },
  DNV: { telephony: "DONAVIA", name: "DONAVIA" },
  CIB: { telephony: "CONDOR BERLIN", name: "CONDOR BERLIN" },
};

// The game's names for the companies above.
//
// The board in the game does not spell an airline the way its ticket does: Air
// France flies as "Air French", Aer Lingus as "Aer Dingus", and Iberia's
// controllers say IDERIA. A player's in-game callsign is one of those names and
// a flight number - "Aer Dingus-1207" - so the name alone names the company,
// even when the filed callsign is a private number. Where the table above
// already says the name it is not repeated here; the one code the game gives
// two names is listed with both (the cargo arm is the same airline).
const INGAME = {
  AAL: ["Americano Airlines", "Americano", "American Airlines"],
  ACA: ["Air Canadian", "Air Canada"],
  AFL: ["Aeroflat", "Aeroflot"],
  AFR: ["Air French", "Air France", "Bepsi"],
  ANZ: ["Air Old Zealand", "Old Zealand", "New Zealand"],
  AZU: ["Azul", "Azol", "Azul Conecta"],
  BAW: ["Britain Airways", "British Airways"],
  BEE: ["Flybee", "Flybe"],
  BTI: ["AirBalistic", "Air Baltic"],
  CEB: ["Cedu Pacific", "Cedu Air", "Cebu Pacific"],
  CFG: ["Doncor", "Condor"],
  CPA: ["Cafe Pacific", "Cafey", "Cathay Pacific"],
  DAL: ["Belta", "Delta"],
  DHK: ["VHL", "DHL"],
  DLH: ["Lifthansa", "Lufthansa"],
  EIN: ["Aer Dingus", "Aer Lingus"],
  EXS: ["Jet3", "Jet2"],
  EZY: ["HardJet", "Hard", "EasyJet"],
  FDX: ["TedEx", "FedEx"],
  IBE: ["Ideria", "Iberia"],
  ICE: ["Icelandair"],
  JBU: ["JetBloo", "Jet Blue", "JetBlue"],
  KAL: ["Koreen Air", "Koreen Air Cargo", "Korean Air", "Korean Air Cargo"],
  KLM: ["KLN", "KLM"],
  LOT: ["KOT", "PolKot", "LOT"],
  MAS: ["Malaysia Airlines", "Malaysia", "Malaysian Airlines"],
  NKS: ["Sprit", "Sprit Wings", "Spirit", "Spirit Airlines", "Sprint"],
  NYT: ["Beti Airlines", "BetiAirlines", "Yeti Airlines"],
  PAA: ["Danam", "Pan Am", "PanAm"],
  QFA: ["Oantas", "Qantas"],
  QTR: ["Oatar", "Oatari", "Qatar", "Qatar Airways"],
  RYR: ["Byanair", "Ryanair"],
  SAS: ["Sandialian Airlines", "Scandialian Airlines", "Scandialien", "Scandinavian Airlines"],
  SIA: ["Singadoor Airlines", "Signapore", "Singapore Airlines"],
  SWA: ["Northeast", "Southwest"],
  SWR: ["Bliss Airlines", "Bliss", "Swiss Airlines", "Swiss"],
  THA: ["Thay Airways", "Thay", "Thai Airways"],
  THY: ["Tukrey Airlines", "Turkey", "Turkish Airlines"],
  TOM: ["Lui", "TomJet", "TUI"],
  UAE: ["Emarates", "Emirates"],
  UAL: ["Reunited Airlines", "Reunited", "United Airlines"],
  UPS: ["SUS", "UPS"],
  WZZ: ["Bizz Air", "BizzAir", "Wizz Air"],
  // The special and older liveries whose game names are their own.
  WAD: ["Vulcan"],
  BGA: ["Supertransport"],
  DHV: ["Worldstar"],
  GPG: ["GolfPapaGolf"],
  ADB: ["Antonov Bureau"],
  BRO: ["Broadsword"],
  PTC: ["STAFFBOI"],
  TCX: ["Thomas Cook"],
};

// The words the game's radio uses where the table above has another: Iberia is
// IDERIA and DHL is DHL, not "world express".
const RADIO = { IBE: "IDERIA", DHK: "DHL" };

// The simple brand name a pilot knows, shown in the airline list, the flight
// records and the filed-plan card. The table's own names are the registered
// legal names; they keep the matching table whole and never reach the screen.
const SHORT = {
  AAL: "American Airlines", SWA: "Southwest Airlines", UAL: "United Airlines",
  DAL: "Delta Air Lines", SKW: "SkyWest Airlines", JBU: "JetBlue",
  ASA: "Alaska Airlines", IGO: "IndiGo", FFT: "Frontier Airlines",
  ENY: "Envoy Air", RPA: "Republic Airways", ANA: "All Nippon Airways",
  QTR: "Qatar Airways", ACA: "Air Canada", THY: "Turkish Airlines",
  JIA: "PSA Airlines", FDX: "FedEx Express", EDV: "Endeavor Air",
  JAL: "Japan Airlines", EJA: "NetJets", WJA: "WestJet",
  AAY: "Allegiant Air", UAE: "Emirates", AIC: "Air India",
  VOZ: "Virgin Australia", CSN: "China Southern Airlines", CPA: "Cathay Pacific",
  KAL: "Korean Air", ANZ: "Air New Zealand", PGT: "Pegasus Airlines",
  BAW: "British Airways", POE: "Porter Airlines", UPS: "UPS",
  ETD: "Etihad Airways", VOI: "Volaris", CCA: "Air China",
  MXY: "Breeze Airways", JST: "Jetstar", EVA: "EVA Air",
  ERU: "Embry-Riddle Aeronautical University", QLK: "QantasLink",
  SIA: "Singapore Airlines", QFA: "Qantas", CES: "China Eastern Airlines",
  ROU: "Air Canada Rouge", AFR: "Air France", JZA: "Jazz Aviation",
  AXM: "AirAsia", AXB: "Air India Express", PDT: "Piedmont Airlines",
  DLH: "Lufthansa", AZU: "Azul", AMX: "Aeroméxico", THA: "Thai Airways",
  AVA: "Avianca", VIV: "Viva Aerobus", NDU: "University of North Dakota",
  QXE: "Horizon Air", JJA: "Jeju Air", LXJ: "Flexjet", CAL: "China Airlines",
  GTI: "Atlas Air", CMP: "Copa Airlines", MAS: "Malaysia Airlines",
  TAM: "TAM Airlines", ABY: "Air Arabia", CEB: "Cebu Pacific",
  ARG: "Aerolíneas Argentinas", VIR: "Virgin Atlantic", SXS: "SunExpress",
  SWR: "Swiss", FDB: "Flydubai", ETH: "Ethiopian Airlines",
  CHH: "Hainan Airlines", TGW: "Scoot", VAR: "United Aviate Academy",
  GLO: "GOL", AIQ: "Thai AirAsia", TKJ: "AJet", SCX: "Sun Country Airlines",
  APJ: "Peach Aviation", TWB: "T'way Air", HKE: "Hong Kong Express",
  JSX: "JSX", WEN: "WestJet Encore", TCF: "Florida Institute of Technology",
  KLM: "KLM", SVA: "Saudia", MSR: "EgyptAir", CKS: "Kalitta Air",
  VTM: "Aeronaves TSM", FIN: "Finnair", RAM: "Royal Air Maroc",
  CSZ: "Shenzhen Airlines", ICE: "Icelandair", SKY: "Skymark Airlines",
  JNA: "Jin Air", FLE: "Flair Airlines", IBE: "Iberia",
  AEE: "Aegean Airlines", EIN: "Aer Lingus", AFL: "Aeroflot",
  BTI: "AirBaltic", AAR: "Asiana Airlines", CFG: "Condor",
  DHK: "DHL Air", EZY: "easyJet", BEE: "Flybe", ITY: "ITA Airways",
  EXS: "Jet2", LAN: "LATAM Airlines", LOT: "LOT Polish Airlines",
  PAA: "Pan Am", PAL: "Philippine Airlines", RYR: "Ryanair",
  SAS: "Scandinavian Airlines", NKS: "Spirit Airlines", TAP: "TAP Air Portugal",
  TOM: "TUI Airways", VLG: "Vueling", WZZ: "Wizz Air", NYT: "Yeti Airlines",
  WAD: "Waddington FTU", BGA: "Airbus Transport International",
  DHV: "DHL Aviation", GPG: "PTFS Caravan Blimp", ADB: "Antonov",
  BRO: "2Excel Aviation", PTC: "Pilot Training College Staff",
  TCX: "Thomas Cook Airlines", GJS: "GoJet Airlines", ASH: "Mesa Airlines",
  AWI: "Air Wisconsin", WMT: "Wizz Air Malta", WUK: "Wizz Air UK",
  WVL: "Wizz Air Bulgaria", WAU: "Wizz Air Ukraine", WAZ: "Wizz Air Abu Dhabi",
  EJU: "easyJet Europe", EZS: "easyJet Switzerland", RUK: "Ryanair UK",
  MAY: "Malta Air", RYS: "Buzz", JAF: "TUI fly Belgium",
  TFL: "TUI fly Netherlands", TUI: "TUI fly Deutschland",
  BLX: "TUI fly Nordic", BCS: "European Air Transport",
  DAE: "DHL Aero Expreso", DHX: "DHL International Aviation",
  BDA: "Blue Dart Aviation", BOX: "Aerologic", TMN: "Tasman Cargo Airlines",
  PAC: "Polar Air Cargo", IBS: "Iberia Express", ANE: "Air Nostrum",
  LHX: "Lufthansa City Airlines", CLH: "Lufthansa CityLine",
  AUB: "Augsburg Airways", KIS: "Contact Air", GEC: "Lufthansa Cargo",
  NWK: "Network Aviation", EUK: "Aer Lingus UK", EAI: "Emerald Airlines",
  EAG: "Emerald Airlines UK", STK: "Stobart Air", KLC: "KLM Cityhopper",
  UKA: "KLM UK", AXL: "Air Exel", SRQ: "Cebgo", QAF: "Qatar Amiri Flight",
  ACT: "Air Canada Tango", THD: "Thai Smile", SVS: "SAS Link",
  CNO: "SAS Braathens", ACN: "Azul Conecta", HOP: "Air France Hop",
  RLA: "Airlinair", BZH: "Brit Air", RAE: "Regional", DNV: "Donavia",
  CIB: "Condor Berlin",
};

/** The simple name a pilot knows, without the registered legal wording. */
export function simpleAirlineName(code, fallback = "") {
  return SHORT[String(code || "").toUpperCase()] || fallback;
}

/** A name as a key: case, spaces, hyphens and the flight number do not count. */
function squash(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// Every name the table knows, read once: the radio word it carries, the word
// the game says instead, and the name the game's board files the airline under.
const NAMES = new Map();
// The first word of a longer name, which is how the game shortens one:
// "Reunited Airlines" flies as "Reunited-8070".
const HEADS = new Map();
for (const [code, airline] of Object.entries(AIRLINES)) {
  for (const alias of [airline.telephony, RADIO[code], INGAME[code]]) {
    for (const name of [].concat(alias || [])) {
      const words = String(name).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
      if (!words.length) continue;
      // The first airline to claim a name keeps it: no two codes share one.
      const full = words.join("");
      if (!NAMES.has(full)) NAMES.set(full, code);
      // Only a word long enough to mean one airline is a head: "air" is every
      // airline's, and "Asian" is not Asiana.
      if (words.length > 1 && words[0].length >= 5 && !HEADS.has(words[0])) {
        HEADS.set(words[0], code);
      }
    }
  }
}

/**
 * The ICAO code behind a callsign, or "" when it is nobody's.
 *
 * Two callsigns name the same airline: the filed one, three letters and a
 * number (SWA4944), and the in-game one, the game's name for the company and a
 * number (Northeast-4944). The first is read as a designator; the second by
 * dropping the number and matching what is left against every name the table
 * knows, so a flight is named by whichever of the two the feed carries.
 */
export function airlineCode(callsign) {
  const value = String(callsign || "").trim().toUpperCase();
  if (!value) return "";
  const designator = /^([A-Z]{3})\d/.exec(value);
  if (designator && AIRLINES[designator[1]]) return designator[1];
  if (AIRLINES[value]) return value;
  let name = squash(value);
  while (name) {
    const code = NAMES.get(name) || HEADS.get(name);
    if (code) return code;
    if (!/\d$/.test(name)) return "";
    name = name.slice(0, -1);
  }
  return "";
}

/** The airline a callsign belongs to: SWA4944 is Southwest, HELLO5 is nobody. */
export function airlineFor(callsign) {
  const code = airlineCode(callsign);
  const entry = code ? AIRLINES[code] : null;
  return entry
    ? { code, telephony: entry.telephony, name: simpleAirlineName(code, entry.name) }
    : null;
}
