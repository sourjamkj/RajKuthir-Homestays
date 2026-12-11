with open('artifacts/raj-kuthir/src/components/AdminWhatsAppInbox.tsx', 'r', encoding='utf-8') as f:
    content = f.read()

old = """                            ))}
                            <button
                              type="button"
                              onClick={() => setShowTemplatesDrawer((v) => !v)}
                              className="rounded-full border border-border bg-secondary/60 px-2.5 py-0.5 text-[10px] font-bold text-primary hover:bg-secondary"
                            >
                              {showTemplatesDrawer ? 'Close templates' : `All templates & PDFs (${tplOptions.length})`}
                            </button>
                          </div>
                          <div className="flex items-end gap-2">"""

new = """                            ))}
                            <button
                              type="button"
                              onClick={() => setShowTemplatesDrawer((v) => !v)}
                              className="rounded-full border border-border bg-secondary/60 px-2.5 py-0.5 text-[10px] font-bold text-primary hover:bg-secondary"
                            >
                              {showTemplatesDrawer ? 'Close templates' : `All templates & PDFs (${tplOptions.length})`}
                            </button>
                            <button
                              type="button"
                              onClick={() => setShowSendToNumberDrawer((v) => !v)}
                              className="rounded-full border border-border bg-secondary/60 px-2.5 py-0.5 text-[10px] font-bold text-primary hover:bg-secondary ml-1"
                            >
                              {showSendToNumberDrawer ? 'Close send-to-number' : `Send to new number`}
                            </button>
                          </div>
                          <div className="flex items-end gap-2">"""

if old in content:
    content = content.replace(old, new)
    with open('artifacts/raj-kuthir/src/components/AdminWhatsAppInbox.tsx', 'w', encoding='utf-8') as f:
        f.write(content)
    print('SUCCESS: Replaced')
else:
    print('FAIL: old string not found')