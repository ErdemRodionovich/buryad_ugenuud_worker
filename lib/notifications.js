module.exports = function createNotificationsModule(runtime) {
  const maxNotifications = 100
  const newPollCheckInterval = 24 * 60 * 60 * 1000
  const nativeNotificationsKey = Symbol('nativeNotifications')
  let notificationQueue = Promise.resolve()
  let newPollCheckTimer = null

  function enqueueNotifications(operation) {
    const result = notificationQueue.then(operation)
    notificationQueue = result.catch(runtime.sendError)
    return notificationQueue
  }

  async function getStateKey() {
    if (!runtime.userBase && runtime.userBaseReady) await runtime.userBaseReady
    if (!runtime.userBase) throw new Error('User profile is not ready')
    await runtime.localStateView.ready()
    const userKey = runtime.keyId(runtime.userBase.key)
    const deviceKey = runtime.keyId(runtime.userBase.local.key)
    return `notifications/${userKey}/${deviceKey}`
  }

  async function loadState() {
    const key = await getStateKey()
    const entry = await runtime.localStateView.get(key)
    return {
      key,
      state: entry?.value || {
        items: [],
        snapshots: { languages: {}, devices: null },
        newPollCheck: null
      }
    }
  }

  async function publishState(key, state) {
    const nativeNotifications = state[nativeNotificationsKey] || []
    state.items.sort((left, right) => right.createdAt - left.createdAt)
    await runtime.localStateView.put(key, state)
    delete state[nativeNotificationsKey]
    runtime.pipe.write(JSON.stringify({ type: 'notifications', data: state.items }))
    for (const notification of nativeNotifications) {
      runtime.pipe.write(JSON.stringify({ type: 'native-notification', data: notification }))
    }
  }

  function queueNativeNotification(state, notification) {
    if (!state[nativeNotificationsKey]) state[nativeNotificationsKey] = []
    state[nativeNotificationsKey].push({ ...notification })
  }

  function getNewPollCheck(state, now) {
    if (!state.newPollCheck || !Number.isFinite(state.newPollCheck.checkedAt)) {
      state.newPollCheck = { checkedAt: now, pending: {} }
    } else if (!state.newPollCheck.pending) {
      state.newPollCheck.pending = {}
    }
    return state.newPollCheck
  }

  function checkNewPollNotifications(state, now) {
    const newPollCheck = getNewPollCheck(state, now)
    if (now - newPollCheck.checkedAt < newPollCheckInterval) return

    for (const [languageId, pending] of Object.entries(newPollCheck.pending)) {
      if (pending.count < 1) continue
      addNotification(state, {
        type: 'new-polls',
        languageId,
        languageName: pending.languageName,
        count: pending.count,
        createdAt: now,
        read: false
      })
    }
    newPollCheck.checkedAt = now
    newPollCheck.pending = {}
  }

  function scheduleNewPollCheck(state) {
    if (newPollCheckTimer) clearTimeout(newPollCheckTimer)
    const newPollCheck = state.newPollCheck
    if (!newPollCheck || !Number.isFinite(newPollCheck.checkedAt)) return

    const delay = Math.max(0, newPollCheck.checkedAt + newPollCheckInterval - Date.now())
    newPollCheckTimer = setTimeout(() => {
      enqueueNotifications(async () => {
        const { key, state: currentState } = await loadState()
        checkNewPollNotifications(currentState, Date.now())
        await publishState(key, currentState)
        scheduleNewPollCheck(currentState)
      }).catch(runtime.sendError)
    }, delay)
  }

  function addNotification(state, notification) {
    if (notification.type === 'new-polls') {
      const unreadNotification = state.items.find(
        (item) =>
          item.type === 'new-polls' && item.languageId === notification.languageId && !item.read
      )
      if (unreadNotification) {
        unreadNotification.count += notification.count
        unreadNotification.createdAt = notification.createdAt
        queueNativeNotification(state, unreadNotification)
        return
      }
    }

    notification.id = runtime.keyId(runtime.crypto.randomBytes(8))
    state.items.unshift(notification)
    queueNativeNotification(state, notification)
    if (state.items.length > maxNotifications) state.items.length = maxNotifications
  }

  async function readLanguageSnapshot(context, accountKey, voterKey) {
    const { view } = context.base
    const polls = {}
    const pollsStream = view.createReadStream({ gte: 'polls/', lte: 'polls/\xff' })
    for await (const { key, value } of pollsStream) {
      if (key.includes('/closed')) continue
      const poll = JSON.parse(value)
      const creator = String(poll.creator || '').toLowerCase()
      const ownsPoll = Boolean(accountKey && creator === accountKey)
      const hasVoted = Boolean(voterKey && (await view.get(`votes/${poll.id}/${voterKey}`)))
      const watched = ownsPoll || hasVoted
      const comments = []
      if (watched) {
        const commentsStream = view.createReadStream({
          gte: `comments/${poll.id}/`,
          lte: `comments/${poll.id}/\xff`
        })
        for await (const { key: commentKey } of commentsStream) {
          comments.push(commentKey.slice(`comments/${poll.id}/`.length))
        }
      }
      polls[poll.id] = {
        id: poll.id,
        creator,
        closed: (await view.get(`polls/${poll.id}/closed`)) !== null,
        question: String(poll.question || ''),
        watched,
        comments
      }
    }

    const translations = {}
    const translationsStream = view.createReadStream({
      gte: 'translations/',
      lte: 'translations/\xff'
    })
    for await (const { value } of translationsStream) {
      const translation = JSON.parse(value)
      translations[translation.translationID] = {
        sourcePollId: translation.sourcePollId || null,
        savedBy: translation.savedBy || null
      }
    }

    const roles = []
    if (accountKey) {
      const rolesStream = view.createReadStream({
        gte: `roles/${accountKey}/`,
        lte: `roles/${accountKey}/\xff`
      })
      for await (const { key } of rolesStream) {
        roles.push(key.slice(`roles/${accountKey}/`.length))
      }
    }

    return { polls, translations, roles: roles.sort() }
  }

  async function sendNewComment(context, poll, commentId, accountKey, state) {
    const commentEntry = await context.base.view.get(`comments/${poll.id}/${commentId}`)
    if (!commentEntry) return
    const comment = JSON.parse(commentEntry.value)
    if (comment.author === accountKey) return
    const authorEntry = await context.base.view.get(`members/${comment.author}`)
    const authorProfile = authorEntry ? JSON.parse(authorEntry.value) : null
    addNotification(state, {
      type: 'new-comment',
      languageId: context.id,
      languageName: context.name || '',
      pollId: poll.id,
      pollQuestion: poll.question,
      commentAuthor: authorProfile?.nickname || comment.author.slice(0, 12),
      commentText: String(comment.text || '').slice(0, 180),
      createdAt: comment.createdAt || Date.now(),
      read: false
    })
  }

  function trackLanguageNotifications(context, notify = true, checkDaily = true) {
    return enqueueNotifications(async () => {
      const { key, state } = await loadState()
      const accountKeyPair = await runtime.getAccountSigningKeyPair()
      const accountKey = accountKeyPair?.publicKey.toLowerCase() || null
      const voterKey = runtime.userBase ? runtime.keyId(runtime.userBase.key) : null
      const snapshot = await readLanguageSnapshot(context, accountKey, voterKey)
      const previous = state.snapshots.languages[context.id]
      const createdAt = Date.now()
      const newPollCheck = getNewPollCheck(state, createdAt)

      if (previous && notify) {
        const newPollCount = Object.values(snapshot.polls).filter(
          (poll) => !previous.polls[poll.id]
        ).length
        if (newPollCount > 0) {
          const pending = newPollCheck.pending[context.id] || {
            count: 0,
            languageName: context.name || ''
          }
          pending.count += newPollCount
          pending.languageName = context.name || ''
          newPollCheck.pending[context.id] = pending
        }

        for (const [pollId, poll] of Object.entries(snapshot.polls)) {
          const previousPoll = previous.polls[pollId]
          if (!previousPoll) continue
          if (poll.creator === accountKey && !previousPoll.closed && poll.closed) {
            addNotification(state, {
              type: 'poll-closed',
              languageId: context.id,
              languageName: context.name || '',
              pollId,
              pollQuestion: poll.question,
              createdAt,
              read: false
            })
          }

          if (!poll.watched || !previousPoll.watched) continue
          const previousComments = new Set(previousPoll.comments)
          for (const commentId of poll.comments) {
            if (!previousComments.has(commentId)) {
              await sendNewComment(context, { ...poll, id: pollId }, commentId, accountKey, state)
            }
          }
        }

        for (const [translationId, translation] of Object.entries(snapshot.translations)) {
          if (
            previous.translations[translationId] ||
            !translation.sourcePollId ||
            translation.savedBy === accountKey
          ) {
            continue
          }
          const sourcePoll = snapshot.polls[translation.sourcePollId]
          if (sourcePoll?.creator !== accountKey) continue
          addNotification(state, {
            type: 'translation-saved',
            languageId: context.id,
            languageName: context.name || '',
            pollId: translation.sourcePollId,
            pollQuestion: sourcePoll.question,
            createdAt,
            read: false
          })
        }

        const previousRoles = new Set(previous.roles)
        const currentRoles = new Set(snapshot.roles)
        for (const role of currentRoles) {
          if (previousRoles.has(role)) continue
          addNotification(state, {
            type: 'role-change',
            languageId: context.id,
            languageName: context.name || '',
            role,
            enabled: true,
            createdAt,
            read: false
          })
        }
        for (const role of previousRoles) {
          if (currentRoles.has(role)) continue
          addNotification(state, {
            type: 'role-change',
            languageId: context.id,
            languageName: context.name || '',
            role,
            enabled: false,
            createdAt,
            read: false
          })
        }
      }

      state.snapshots.languages[context.id] = snapshot
      if (checkDaily) checkNewPollNotifications(state, createdAt)
      await publishState(key, state)
      if (checkDaily) scheduleNewPollCheck(state)
    })
  }

  function trackUserNotifications(notify = true) {
    return enqueueNotifications(async () => {
      const { key, state } = await loadState()
      const devices = {}
      for await (const { key: deviceKey, value } of runtime.userBase.view.createReadStream({
        gte: 'devices/',
        lte: 'devices/\xff'
      })) {
        devices[deviceKey.slice('devices/'.length)] = JSON.parse(value)
      }

      const previousDevices = state.snapshots.devices
      const createdAt = Date.now()
      if (previousDevices && notify) {
        for (const [deviceKey, device] of Object.entries(devices)) {
          const previousDevice = previousDevices[deviceKey]
          const deviceName = device.deviceName || deviceKey.slice(0, 12)
          if (device.active === true && previousDevice?.active !== true) {
            addNotification(state, {
              type: 'device-change',
              deviceName,
              enabled: true,
              createdAt,
              read: false
            })
          } else if (
            device.active === false &&
            (previousDevice?.active === true || (!previousDevice && device.pairedAt))
          ) {
            addNotification(state, {
              type: 'device-change',
              deviceName: previousDevice.deviceName || deviceName,
              enabled: false,
              createdAt,
              read: false
            })
          }
        }
      }

      state.snapshots.devices = devices
      await publishState(key, state)
    })
  }

  async function initializeNotifications() {
    for (const context of runtime.languages.values()) {
      await trackLanguageNotifications(context, true, false)
    }
    await runNewPollCheck()
    await trackUserNotifications()
    return handleNotifications({ cmd: 'get' })
  }

  function runNewPollCheck() {
    return enqueueNotifications(async () => {
      const { key, state } = await loadState()
      checkNewPollNotifications(state, Date.now())
      await publishState(key, state)
      scheduleNewPollCheck(state)
    })
  }

  function handleNotifications(operation) {
    if (operation.cmd === 'get') {
      return enqueueNotifications(async () => {
        const { key, state } = await loadState()
        await publishState(key, state)
      })
    }
    if (operation.cmd === 'mark-read' || operation.cmd === 'mark-all-read') {
      return enqueueNotifications(async () => {
        const { key, state } = await loadState()
        for (const notification of state.items) {
          if (operation.cmd === 'mark-all-read' || notification.id === operation.notificationId) {
            notification.read = true
          }
        }
        await publishState(key, state)
      })
    }
    throw new Error('Unknown notifications command')
  }

  return {
    initializeNotifications,
    trackLanguageNotifications,
    trackUserNotifications,
    handleNotifications
  }
}
