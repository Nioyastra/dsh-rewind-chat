// Invoked inside SessionController's authorized public operation.
export function generationCommand(ctx, request, run) {
  const owner = ctx.get('rewindAdmissions')
  return owner ? owner.run(request.sessionId, physical => run({ ...request, sessionId: physical })) : run(request)
}
