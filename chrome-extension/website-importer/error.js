const messages = {
  capture: 'Chrome could not read this tab. Open a regular publisher game page in a Chrome tab, wait for it to load, then click the extension again.',
  handoff: 'Ludora Admin could not accept this capture. Check that Admin is available, then return to the game page and try again.',
  'sign-in': 'Sign in to Ludora Admin, then return to the publisher page and click the extension again.'
};
document.getElementById('message').textContent = messages[location.hash.slice(1)] || messages.handoff;
document.getElementById('admin').href = adminTarget.ui;
