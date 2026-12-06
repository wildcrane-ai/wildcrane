# Emails

Write and render each email in React Email.

- **Templates**: reuse a matching template from `email/` beside the task's Asset folder.
- **Code**: save `<email>.tsx` in the task's Asset folder and default-export the email
  with its `subject` and preview text.
- **Render**: copy `$WILDCRANE_STUDIO_DIR/scripts/render.mjs` into the working folder and run
  `node render.mjs` with the full path to the saved `.tsx` file. The HTML and text are written beside it.
- **Display**: Show `asset:<email>.html` with `<Asset src="asset:<email>.html" frame="responsive" />` and `asset:<email>.txt` in a plain Asset.
  Use a Set for multiple emails.
