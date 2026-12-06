# Studio Dashboard

Give a Studio its own page for browsing deliverables or using an interactive tool. WildCrane hosts the static files and adds a Dashboard shortcut to the Studio.

## Prepare the page

Build a folder with `index.html` at its root. Keep styles, scripts and images inside the folder, and reference them with relative paths. Serve it over local HTTP and try it on desktop and phone before publishing.

Review the layout and behavior of a new design before building from it. Use the approved design when one is available.

## Publish and open

Find the Studio ID with `akb studio list`, then publish the built folder. Replace `<studio>` with that ID and `./dist` with your output folder.

```sh
akb studio list
akb studio dashboard publish <studio> ./dist --access private
```

The command returns the Dashboard URL. Open it from the Studio or the Dashboards shortcut in the [Web Console](https://app.wildcrane.ai/). Publish the rebuilt folder again to update the same Dashboard.

## Choose who can open it

> [!WARNING]
> New Dashboards are private by default. Authorized workspace members can open a private Dashboard through WildCrane. Set `--access public` only when the page and every included file can be shared with anyone who has the URL. You can also change visibility in the Studio settings.
