'use strict';

const { webFrame } = require('electron');

// Provider navigation stays hidden unless the layout runtime explicitly
// enables the site-sidebar fallback. Deciding this from the first frame, rather
// than only after the first extraction, keeps a sidebar from painting and then
// disappearing while the provider application boots.
const BOOT_CSS = `
  html:not([data-camellia-web-site-sidebar-visible]) .dc04ec1d,
  html:not([data-camellia-web-site-sidebar-visible]) ._4cbcd96,
  html:not([data-camellia-web-site-sidebar-visible]) .sidebar-slot,
  /* Doubao mounts its navigation inside an outer column before the nav marker
     exists. Hide a first column that is not the chat surface itself so its
     divider cannot paint and then disappear while the application boots. */
  html:not([data-camellia-web-site-sidebar-visible])
    #chat-route-main > div:first-child:not(:has(
      #input-engine-container, #flow-chat-guidance-page, .tiptap.ProseMirror
    )),
  html:not([data-camellia-web-site-sidebar-visible])
    div:has(> nav[data-testid="chat_route_layout_leftside_nav"]) {
    display: none !important;
  }
`;

try {
  webFrame.insertCSS(BOOT_CSS);
} catch {
  const install = () => {
    const style = document.createElement('style');
    style.textContent = BOOT_CSS;
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.documentElement) install();
  else document.addEventListener('DOMContentLoaded', install, { once: true });
}
