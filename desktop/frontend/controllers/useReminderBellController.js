import { useCallback, useEffect, useRef, useState } from 'react';
import { getReminderDueState, reminderBellKey } from '../utils/reminderPresentation.js';
import { playReminderSound } from '../utils/notificationSound.js';

export function useReminderBellController(threads) {
  const latestThreadsRef = useRef(threads);
  latestThreadsRef.current = threads;

  const reminderBellRungRef = useRef(new Set());
  const reminderBellFirstPassRef = useRef(true);
  const [reminderBellMuted, setReminderBellMuted] = useState(() => new Set());
  const reminderBellMutedRef = useRef(reminderBellMuted);

  useEffect(() => {
    reminderBellMutedRef.current = reminderBellMuted;
  }, [reminderBellMuted]);

  const evaluateReminderBells = useCallback(() => {
    const list = latestThreadsRef.current || [];
    if (!reminderBellFirstPassRef.current && list.length === 0) return;
    const now = Date.now();
    const dueKeys = [];
    for (const thread of list) {
      if (getReminderDueState(thread, now).isDue) dueKeys.push(reminderBellKey(thread));
    }
    if (reminderBellFirstPassRef.current) {
      for (const key of dueKeys) reminderBellRungRef.current.add(key);
      reminderBellFirstPassRef.current = false;
      return;
    }
    let hasNewDue = false;
    for (const key of dueKeys) {
      if (reminderBellMutedRef.current.has(key) || reminderBellRungRef.current.has(key)) continue;
      reminderBellRungRef.current.add(key);
      hasNewDue = true;
    }
    if (hasNewDue) playReminderSound();
  }, []);

  useEffect(() => {
    evaluateReminderBells();
  }, [threads, evaluateReminderBells]);

  useEffect(() => {
    const detectTimer = setInterval(evaluateReminderBells, 30000);
    const repeatTimer = setInterval(() => {
      const now = Date.now();
      const list = latestThreadsRef.current || [];
      const hasUrgent = list.some((thread) =>
        getReminderDueState(thread, now).isDue
        && !reminderBellMutedRef.current.has(reminderBellKey(thread)));
      if (hasUrgent) playReminderSound();
    }, 60000);
    return () => {
      clearInterval(detectTimer);
      clearInterval(repeatTimer);
    };
  }, [evaluateReminderBells]);

  const handleToggleReminderBell = useCallback((thread) => {
    const key = reminderBellKey(thread);
    setReminderBellMuted((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  return {
    reminderBellMuted,
    handleToggleReminderBell,
  };
}
