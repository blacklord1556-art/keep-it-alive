// settings.example.js
//
//   cp settings.example.js settings.js      then put your real keys in settings.js
//
// settings.js is git-ignored on purpose: it holds API keys, so it must never be
// committed or shared. This example file is the only version that lives in git.
//
// There are two ways to list boxes. Use whichever stays readable at your size —
// both can be present at once, and duplicates are reported, not silently merged.

export default {
  // How often each box is checked, unless a box sets its own. 60–1500 seconds.
  intervalSeconds: 300,

  // ---------------------------------------------------------------- form 1: table
  // One line per box, three fields you already have: id, key, url. Paste straight
  // from a spreadsheet (tabs are fine). Column order does not matter — a field is
  // recognised by its shape: m_… = id, ibk_… = key, http… = url, anything else
  // is the label. Lines starting with # are comments. Scales to 100+ boxes.
  table: `
# label          machine id                        api key                             public url
xeon-xmd         m_agrez56gefl375ufwi7lrlohui      ibk_REPLACE_WITH_YOUR_KEY           https://3001-agrez56gefl375ufwi7lrlohui.instabox.tech
second-box       m_REPLACE_WITH_SECOND_MACHINE_ID   ibk_REPLACE_WITH_ITS_KEY            https://3001-second.instabox.tech
third-box        m_REPLACE_WITH_THIRD_MACHINE_ID    ibk_REPLACE_WITH_ITS_KEY            https://3001-third.instabox.tech
  `,

  // ------------------------------------------------------------- form 2: objects
  // Use this when a box needs something the table cannot say: its own interval,
  // or an entry you want to keep in the file without watching it.
  servers: [
    {
      name: 'xeon-xmd-obj',
      machineId: 'm_REPLACE_ME',
      apiKey: 'ibk_REPLACE_WITH_YOUR_KEY',
      publicUrl: 'https://3001-replace-me.instabox.tech',
      intervalSeconds: 240, // optional, 60–1500
      enabled: true, // optional, false keeps the entry but stops watching it
    },
  ],
}

// Fields, in order of how much they matter:
//
//   machineId   required   the m_… id from InstaBox; a rebuilt machine gets a new one
//   apiKey      required   needs machines:read + machines:write for that machine
//   publicUrl   strong     the box's /health URL. Without it the box can still be
//                          woken, but there is no proof the bot answers and no "use"
//                          registered, so the run window stays at 120 minutes
//   name        optional   dashboard label; defaults to "box 1", "box 2"…
//
// A bad entry is isolated: it is reported on the dashboard and in the console as
// one sentence, and every other box keeps running.
//
// After editing this file: dashboard → "Reload settings.js". No restart needed.
