# Premier Weather feed: sources and setup (Dec 31)

Blends free sources into one reading per value (temp, wind, gusts, rain chance and amount, clouds) and reports agreement.

Always on, no key: NWS grid forecast (15 min), NWS KOUN reading (2 min), AWC airport reports KOUN/KTIK/KOKC/KPWA (1 min), NOAA MRMS radar rain last hour (5 min), NWS alerts (30 sec), EPA UV, NOAA normals.
Optional: PIRATE_KEY secret (Pirate Weather free plan, 10,000 calls a month, commercial use allowed; HRRR hourly + minute-by-minute rain), CONTACT text variable (MET Norway, free, CC BY 4.0, asks for a contact in the User-Agent).
Optional scoring: D1 binding DB + cron "5 * * * *" logs each source's forecast and the Norman reading hourly; /api/score ranks sources; AUTO_WEIGHTS=1 lets scores set the weights.
Left out: Open-Meteo (non-commercial only), Oklahoma Mesonet (paid for businesses), Synoptic (paid for commercial use), no free business-use lightning feed found.
