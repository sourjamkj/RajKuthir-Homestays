with open('artifacts/raj-kuthir/src/components/AdminWhatsAppInbox.tsx', 'r', encoding='utf-8') as f:
    content = f.read()

old = """                    );

                    if (!selected?.replyWindowOpen) return templateComposer;

                    return ("""

new = """                    );

                    // Send to arbitrary number composer
                    const activeSendToNumberTemplate = tplOptions.find((t) => t.name === sendToNumberTemplate);
                    const sendToNumberComposer = (
                      <div className="border-t border-border bg-secondary/20 p-3">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-primary">
                            Send WhatsApp template to any phone number (works inside & outside 24h):
                          </p>
                          <button
                            type="button"
                            onClick={() => setShowSendToNumberDrawer(false)}
                            className="text-[11px] font-semibold text-muted-foreground hover:text-primary"
                          >
                            Hide
                          </button>
                        </div>
                        <div className="space-y-2">
                          <input
                            type="tel"
                            placeholder="Phone (E.164, e.g. 919876543210)"
                            value={sendToNumberPhone}
                            onChange={(e) => setSendToNumberPhone(e.target.value)}
                            className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-xs outline-none focus:border-primary"
                          />
                          <select
                            value={sendToNumberTemplate}
                            onChange={(e) => {
                              const next = tplOptions.find((t) => t.name === e.target.value);
                              setSendToNumberTemplate(e.target.value);
                              if (next) setSendToNumberParams(next.defaultParams);
                            }}
                            className="w-full rounded-xl border border-border bg-background px-3 py-1.5 text-xs outline-none"
                          >
                            {tplOptions.map((t) => (
                              <option key={t.name} value={t.name}>
                                {t.attachmentKind ? '📄 ' : t.requiresUrlToken ? '🔗 ' : ''}{t.label} ({t.name}){t.ready === false ? ' — needs booking' : ''}
                              </option>
                            ))}
                          </select>
                          <div className="grid gap-1.5 sm:grid-cols-2">
                            {activeSendToNumberTemplate?.paramLabels.map((lbl, idx) => (
                              <input
                                key={lbl}
                                type="text"
                                value={sendToNumberParams[idx] ?? ''}
                                onChange={(e) =>
                                  setSendToNumberParams((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
                                }
                                placeholder={lbl}
                                className="rounded-lg border border-border bg-background px-2.5 py-1 text-xs outline-none focus:border-primary"
                              />
                            ))}
                          </div>
                          <button
                            type="button"
                            disabled={!sendToNumberPhone || !sendToNumberTemplate || sendToNumber.isPending}
                            onClick={() =>
                              sendToNumber.mutate({
                                phone: sendToNumberPhone,
                                templateName: sendToNumberTemplate,
                                params: sendToNumberParams,
                              })
                            }
                            className="w-full inline-flex items-center justify-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-40"
                          >
                            <Send size={12} />
                            {sendToNumber.isPending ? 'Sending…' : 'Send to ' + sendToNumberPhone}
                          </button>
                        </div>
                      </div>
                    );

                    if (!selected?.replyWindowOpen) return templateComposer;

                    return ("""

if old in content:
    content = content.replace(old, new)
    with open('artifacts/raj-kuthir/src/components/AdminWhatsAppInbox.tsx', 'w', encoding='utf-8') as f:
        f.write(content)
    print('SUCCESS: Replaced')
else:
    print('FAIL: old string not found')
    idx = content.find('if (!selected?.replyWindowOpen) return templateComposer;')
    if idx >= 0:
        print('Found at index:', idx)
        print(repr(content[max(0,idx-200):idx+200]))