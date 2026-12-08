/**
 * The owner's words for the "Public report links" settings block, the "address from before" prompt and
 * the Check outcome sentences, in EN and ES, VERBATIM from the approved strings document.
 *
 * WHY A FROZEN TABLE AND NOT THE i18n MAP: these sentences were approved character for character (the
 * strings Doc), and they are shared by two callers that must not drift — the settings block
 * (`servers/gateway/dashboard/settings/sections/remote-exposure.js`) and the owner CLI's `check` verb
 * (`scripts/cli/reports-public-origin.mjs` prints the EN sentence and exits 0 only on `ok`). Keeping them
 * in one frozen module makes the shared source of truth explicit, the way the public listener keeps its
 * two approved lines in its own COPY table.
 *
 * A `{address}` placeholder is filled literally by `fillAddress()` (split/join, so a `$` in the value can
 * never be read as a replacement pattern). The page ESCAPES the value before it goes into HTML; this
 * module never builds HTML.
 *
 * THE "ADDRESS FROM BEFORE" PROMPT ASKS THE OWNER TO CONFIRM OWNERSHIP (rev 4.1, lane B's approval
 * condition): that value may have been planted by a bot, and Check cannot tell a hostile front from a
 * real one, so the prompt says whose links are at stake ("anyone who controls it would receive your
 * report links") and `useFailedCheck` is shown when Use ran the same Check the button runs and the
 * address did not pass — nothing is written in that case. The value offered is the BOOT SNAPSHOT the
 * gateway took into `<CROW_HOME>/secrets/reports-public-origin-legacy.json` at its first boot after this
 * update (`servers/shared/reports-link-files.js`), never a live read of the bot-writable row; `bell` is
 * the one-time boot notice for an install whose snapshot holds an address and which has no owner file.
 *
 * HOST-SIDE (node builtins only, and no imports at all here), so a CLI can load it.
 */

export const PUBLIC_REPORT_LINKS_STRINGS = Object.freeze({
  en: Object.freeze({
    title: "Public report links",
    intro: "People who don't use Crow open their reports through a link at this address. Until you save an address here, Crow sends no public links.",
    fieldLabel: "Address",
    fieldHelp: "The https address of your public link page, for example https://reports.example.com. Only that page may answer here, never your dashboard.",
    save: "Save",
    check: "Check",
    turnOff: "Turn off",
    statusOn: "✓ Public links: on, at {address}",
    statusOff: "○ Public links: off. Save an address to turn them on.",
    badAddress: "Enter an https address with nothing after the name, like https://reports.example.com.",
    turnOffConfirm: "Turn off public links? New report emails won't include a public link until you save an address again.",
    saved: "Saved. Press Check to make sure it works.",
    legacyPrompt: "An address from before was found: {address}. Use it only if it is your own address: anyone who controls it would receive your report links. It was kept where a bot could have changed it.",
    useFailedCheck: "✕ Not used: this address didn't pass the check.",
    useIt: "Use it",
    ignore: "Ignore",
    checkOk: "✓ Works: this address shows only the public link page.",
    checkNotListener: "✕ This address reaches something other than the public link page, maybe your dashboard. Point it only at the link page: see the guide.",
    checkTimeout: "✕ No answer within 5 seconds. Check the address, and that the service in front is running.",
    checkTlsError: "✕ The secure connection failed (a certificate or HTTPS problem).",
    checkRefused: "✕ The connection was refused. Check that the service in front is running.",
    checkForbiddenTarget: "✕ Crow won't check this address: it leads to a link-local or cloud-metadata address, which is never a public page.",
    checkTooMany: "Too many checks. Try again in a minute.",
    bell: "Public report links are off after this update. Open Settings → Remote tool exposure → Public report links to save the address.",
  }),
  es: Object.freeze({
    title: "Enlaces públicos de informes",
    intro: "Las personas que no usan Crow abren sus informes con un enlace en esta dirección. Hasta que guardes una dirección aquí, Crow no envía enlaces públicos.",
    fieldLabel: "Dirección",
    fieldHelp: "La dirección https de tu página de enlaces públicos, por ejemplo https://reports.example.com. Aquí solo puede responder esa página, nunca tu panel.",
    save: "Guardar",
    check: "Comprobar",
    turnOff: "Desactivar",
    statusOn: "✓ Enlaces públicos: activados, en {address}",
    statusOff: "○ Enlaces públicos: desactivados. Guarda una dirección para activarlos.",
    badAddress: "Escribe una dirección https sin nada después del nombre, como https://reports.example.com.",
    turnOffConfirm: "¿Desactivar los enlaces públicos? Los nuevos correos de informes no llevarán enlace público hasta que guardes una dirección otra vez.",
    saved: "Guardado. Pulsa Comprobar para asegurarte de que funciona.",
    legacyPrompt: "Se encontró una dirección de antes: {address}. Úsala solo si es tu propia dirección: quien la controle recibiría los enlaces de tus informes. Estaba guardada donde un bot podía cambiarla.",
    useFailedCheck: "✕ No se usó: esta dirección no pasó la comprobación.",
    useIt: "Usarla",
    ignore: "Ignorar",
    checkOk: "✓ Funciona: esta dirección muestra solo la página de enlaces públicos.",
    checkNotListener: "✕ Esta dirección llega a algo distinto de la página de enlaces públicos, quizá tu panel. Haz que apunte solo a la página de enlaces: consulta la guía.",
    checkTimeout: "✕ Sin respuesta en 5 segundos. Revisa la dirección y que el servicio de delante esté funcionando.",
    checkTlsError: "✕ Falló la conexión segura (un problema de certificado o de HTTPS).",
    checkRefused: "✕ Se rechazó la conexión. Revisa que el servicio de delante esté funcionando.",
    checkForbiddenTarget: "✕ Crow no comprobará esta dirección: lleva a una dirección local de enlace o de metadatos de la nube, que nunca es una página pública.",
    checkTooMany: "Demasiadas comprobaciones. Inténtalo de nuevo en un minuto.",
    bell: "Los enlaces públicos de informes están desactivados tras esta actualización. Abre Ajustes → Exposición de herramientas remotas → Enlaces públicos de informes para guardar la dirección.",
  }),
});

/** The strings for one language (`en` for anything that is not `es`). */
export function publicReportLinksStrings(lang) {
  return PUBLIC_REPORT_LINKS_STRINGS[lang === "es" ? "es" : "en"];
}

/** One Check outcome code → the key of its approved sentence in the table above. */
export const CHECK_SENTENCE_KEYS = Object.freeze({
  ok: "checkOk",
  not_listener: "checkNotListener",
  timeout: "checkTimeout",
  tls_error: "checkTlsError",
  refused: "checkRefused",
  forbidden_target: "checkForbiddenTarget",
  too_many: "checkTooMany",
});

/** Fill `{address}` literally (never `String.replace` with a value that could carry `$&`). */
export function fillAddress(template, address) {
  return String(template).split("{address}").join(String(address ?? ""));
}