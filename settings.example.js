// settings.example.js
//
// Copy this file to settings.js and put your real keys in it:
//
//     cp settings.example.js settings.js
//
// settings.js is git-ignored on purpose — it holds API keys, so it must never be
// committed or shared. This example file is the only version that lives in git.
//
// One entry per sandbox you want kept alive. No limit on how many; each box is
// read and acted on independently, and one bad entry does not stop the others.
//
//   name         label for the dashboard. Optional.
//   machineId    the m_… id from InstaBox. Required.
//   apiKey       an InstaBox API key that can read AND start this machine. Required.
//   publicUrl    the box's public URL, so /health can be requested while it runs. Optional
//                but strongly recommended: port traffic is what extends the run window.
//   intervalSeconds  per-box override, 60–1500. Optional; defaults to the value below.
//   enabled      set false to keep an entry but stop watching it. Optional.

export default {
  // How often to check every box that has no intervalSeconds of its own.
  intervalSeconds: 300,

  servers: [
    {
      name: 'xeon-xmd',
      machineId: 'm_agrez56gefl375ufwi7lrlohui',
      apiKey: 'ibk_replace_me_with_a_real_key',
      publicUrl: 'https://3001-agrez56gefl375ufwi7lrlohui.instabox.tech',
    },
    {
      name: 'second-box',
      machineId: 'm_replace_me',
      apiKey: 'ibk_replace_me_with_a_real_key',
      publicUrl: 'https://3001-replace-me.instabox.tech',
      intervalSeconds: 240,
    },
    {
      name: 'spare-box',
      machineId: 'm_also_replace_me',
      apiKey: 'ibk_replace_me_with_a_real_key',
      enabled: false,
    },
  ],
}
