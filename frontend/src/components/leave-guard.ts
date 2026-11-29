type Guard = () => boolean;
let current: Guard | null = null;

export function setLeaveGuard(guard: Guard): () => void {
  current = guard;
  return () => { if (current === guard) current = null; };
}

export function confirmLeave(): boolean {
  return current ? current() : true;
}
