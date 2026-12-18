# Settings search

With Settings open, press Ctrl+K or Command+K. Search for an option, a Bot, a group, or a model. For example, “Chief instructions” opens Chief's settings at Instructions. Arrow keys move through results, Enter selects one, and Escape clears a search before it closes Settings.

`plugin/src/client/settings-search.js` builds a local list of destinations from the available pages, option labels, keywords and display names. It never indexes form contents, credentials, file paths or message history. Matching ignores case, punctuation and differences in character width.

Each result identifies a page, an optional subject and a `data-setting` anchor on that page. The page opens any required section. Search waits for an asynchronous control to appear in the active page, scrolls it into view and briefly outlines it with the current accent. Navigation does not activate a control or change a setting.

When adding a setting, keep its availability check and anchor in sync. `plugin/test/settings-search.test.js` checks destinations, keyboard behavior and focus. The desktop check also exercises a collapsed control and About in Electron.
