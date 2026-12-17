/** The brand mark: a standing stone carved with the Ogham letter dair (D). Decorative only; the
 * link it sits in is named by the "diddaemon" text beside it. Colours come from `.brand-mark` in
 * style.css. */
export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <path className="brand-stone" d="M9,29V12a7,7 0 0 1 14,0V29Z" />
      <path className="brand-cut" d="M16,8V26M16,13H11M16,19H11" />
    </svg>
  );
}
