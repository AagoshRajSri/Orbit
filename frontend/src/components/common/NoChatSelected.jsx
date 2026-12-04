import { motion, AnimatePresence } from "framer-motion";
import {
  Bell, Zap, MessageCircle, Settings, Gamepad2, Lock,
  Hash, ChevronRight, Plus, UserPlus, Flame
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import React, { memo, useMemo, useState, useEffect, useRef, useCallback } from "react";
import { ThemeMainContainer, ThemeCardWrapper } from "./welcome/WelcomeWrappers";
import { useThemeStore } from "../../store/useThemeStore";
import { TruePastelDashboard } from "./welcome/PastelDreamBoard";
import { BusinessLightDashboard, GlowCurve, FloatingDust } from "./welcome/BusinessLightDashboard";
import OrbitApp from "../../themes/amoledTheme";
import OrbitGrind from "../../themes/gamerTheme";
import OrbitVampire from "../../themes/darkTheme";
import OrbitNeonCyberpunk from "../../themes/darkCyberpunkTheme";
import { createPortal } from "react-dom";
import { useNexusStore } from "../../store/useNexusStore";
import NexusActionOverlay from "../nexus/NexusActionOverlay";
import { useChatStore } from "../../store/useChatStore";
import { useAuthStore } from "../../store/useAuthStore";
import { PixelAvatarBadge } from "../avatar/PixelAvatar/PixelAvatarBadge.jsx";
import toast from "../../lib/toast";

// ── Quick-Access Orbital Ring ──────────────────────────────────────────────
const ANIMALS = ['dog', 'cat', 'bunny'];
const animalFor = (id) => ANIMALS[parseInt((id || '').toString().slice(-4) || '0', 16) % ANIMALS.length];

const QuickAccessRing = memo(() => {
  const navigate = useNavigate();
  const { theme } = useThemeStore();
  const nexuses = useNexusStore((s) => s.nexuses);
  const setSelectedNexus = useNexusStore((s) => s.setSelectedNexus);
  const nexusUnread = useNexusStore((s) => s.nexusUnread);
  const users = useChatStore((s) => s.users);
  const contactList = useChatStore((s) => s.contactList);
  const setSelectedUser = useChatStore((s) => s.setSelectedUser);
  const setSelectedNexusStore = useNexusStore((s) => s.setSelectedNexus);
  const onlineUsers = useAuthStore((s) => s.onlineUsers);
  const onlineSet = useMemo(() => new Set(onlineUsers.map((id) => id?.toString())), [onlineUsers]);

  const accentColor = useMemo(() => {
    if (theme === 'gamer-high-energy') return '#00ff66';
    if (theme === 'neon-cyberpunk') return '#b026ff';
    if (theme === 'amoled-dark') return '#00d4ff';
    if (theme === 'light') return '#b08d57';
    if (theme === 'pastel-dream') return '#d060a8';
    return '#7c3aed';
  }, [theme]);

  const contacts = useMemo(() => {
    if (!users.length) return [];
    return users.filter((u) => contactList?.includes((u._id || u.id)?.toString()));
  }, [users, contactList]);

  const handleNexusClick = useCallback((nexus) => {
    setSelectedNexusStore(nexus);
    navigate(`/nexus/${nexus._id || nexus.id}`);
  }, [setSelectedNexusStore, navigate]);

  const handleUserClick = useCallback((user) => {
    setSelectedUser(user);
    setSelectedNexusStore(null);
    navigate(`/chat/${user._id || user.id}`);
  }, [setSelectedUser, setSelectedNexusStore, navigate]);

  const hasItems = nexuses.length > 0 || contacts.length > 0;
  if (!hasItems) return null;

  return (
    <div className="w-full mt-5 mb-1">
      {/* Label */}
      <div className="flex items-center gap-2 mb-3 px-1">
        <div className="h-px flex-1" style={{ background: `${accentColor}40` }} />
        <span className="text-[9px] font-black uppercase tracking-[0.3em] opacity-60"
          style={{ color: 'var(--chat-text)' }}
        >
          Quick Orbit
        </span>
        <div className="h-px flex-1" style={{ background: `${accentColor}40` }} />
      </div>

      {/* Scrollable ring row */}
      <div
        className="flex gap-4 overflow-x-auto pb-2 px-1"
        style={{
          scrollbarWidth: 'none',
          msOverflowStyle: 'none',
          WebkitOverflowScrolling: 'touch',
        }}
      >
        {/* Nexuses */}
        {nexuses.map((nexus) => {
          const nid = (nexus._id || nexus.id)?.toString();
          const unread = nexusUnread[nid] || 0;
          return (
            <button
              key={nid}
              onClick={() => handleNexusClick(nexus)}
              className="flex flex-col items-center gap-1.5 shrink-0 group"
              title={nexus.name}
            >
              {/* Orbital ring wrapper */}
              <div className="relative">
                {/* Animated outer ring */}
                <div
                  className="absolute inset-0 rounded-full"
                  style={{
                    padding: 2,
                    background: unread > 0
                      ? `conic-gradient(${accentColor}, ${accentColor}80, ${accentColor})`
                      : `conic-gradient(${accentColor}40, transparent 60%, ${accentColor}40)`,
                    borderRadius: '50%',
                    animation: unread > 0 ? 'orbit-spin 2s linear infinite' : 'orbit-spin 8s linear infinite',
                    WebkitMaskImage: 'radial-gradient(transparent 65%, black 66%)',
                    maskImage: 'radial-gradient(transparent 65%, black 66%)',
                  }}
                />
                {/* Avatar */}
                <div
                  className="relative size-14 rounded-full flex items-center justify-center overflow-hidden border-2 transition-transform group-hover:scale-105 group-active:scale-95"
                  style={{
                    borderColor: unread > 0 ? accentColor : `${accentColor}50`,
                    background: 'var(--color-base-200)',
                    boxShadow: unread > 0 ? `0 0 12px ${accentColor}60` : 'none',
                  }}
                >
                  <PixelAvatarBadge
                    type={animalFor(nid)}
                    state="idle"
                    size={48}
                    showDot={false}
                    style={{ imageRendering: 'pixelated', width: '100%', height: '100%' }}
                  />
                  {/* Nexus hash overlay */}
                  <div className="absolute bottom-0 right-0 w-4 h-4 rounded-tl-lg flex items-center justify-center"
                    style={{ background: accentColor }}
                  >
                    <Hash size={9} color="#000" strokeWidth={3} />
                  </div>
                </div>
                {/* Unread badge */}
                <AnimatePresence>
                  {unread > 0 && (
                    <motion.span
                      key="badge"
                      initial={{ scale: 0 }}
                      animate={{ scale: 1 }}
                      exit={{ scale: 0 }}
                      className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full text-[9px] font-black flex items-center justify-center z-10 leading-none"
                      style={{ background: accentColor, color: '#000', boxShadow: `0 0 8px ${accentColor}` }}
                    >
                      {unread > 99 ? '99+' : unread}
                    </motion.span>
                  )}
                </AnimatePresence>
              </div>
              {/* Name label */}
              <span
                className="text-[9px] font-black uppercase tracking-wider max-w-[56px] truncate text-center"
                style={{ color: 'var(--chat-text)', opacity: 0.75 }}
              >
                {nexus.name}
              </span>
            </button>
          );
        })}

        {/* Separator between nexus and DMs */}
        {nexuses.length > 0 && contacts.length > 0 && (
          <div className="w-px shrink-0 self-stretch my-2 mx-1"
            style={{ background: `${accentColor}25` }}
          />
        )}

        {/* Direct message contacts */}
        {contacts.map((user) => {
          const uid = (user._id || user.id)?.toString();
          const isOnline = onlineSet.has(uid);
          const unread = Number(user.unreadCount) || 0;
          return (
            <button
              key={uid}
              onClick={() => handleUserClick(user)}
              className="flex flex-col items-center gap-1.5 shrink-0 group"
              title={user.username}
            >
              <div className="relative">
                {/* Pulse ring for online */}
                {isOnline && (
                  <div
                    className="absolute inset-0 rounded-full"
                    style={{
                      background: `conic-gradient(#00ff8840, transparent 60%, #00ff8840)`,
                      borderRadius: '50%',
                      animation: 'orbit-spin 6s linear infinite',
                      WebkitMaskImage: 'radial-gradient(transparent 65%, black 66%)',
                      maskImage: 'radial-gradient(transparent 65%, black 66%)',
                    }}
                  />
                )}
                <div
                  className="relative size-14 rounded-full flex items-center justify-center overflow-hidden border-2 transition-transform group-hover:scale-105 group-active:scale-95"
                  style={{
                    borderColor: isOnline ? '#00ff8880' : `${accentColor}30`,
                    background: 'var(--color-base-200)',
                    boxShadow: unread > 0 ? `0 0 12px ${accentColor}60` : 'none',
                  }}
                >
                  <PixelAvatarBadge
                    type={animalFor(uid)}
                    state="idle"
                    size={48}
                    showDot={false}
                    style={{ imageRendering: 'pixelated', width: '100%', height: '100%' }}
                  />
                  {/* Online dot */}
                  {isOnline && (
                    <div className="absolute bottom-0.5 right-0.5 w-3 h-3 bg-emerald-400 rounded-full border-2 border-[var(--color-base-100)]" />
                  )}
                </div>
                {/* Unread badge */}
                <AnimatePresence>
                  {unread > 0 && (
                    <motion.span
                      key="badge"
                      initial={{ scale: 0 }}
                      animate={{ scale: 1 }}
                      exit={{ scale: 0 }}
                      className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full text-[9px] font-black flex items-center justify-center z-10 leading-none"
                      style={{ background: accentColor, color: '#000' }}
                    >
                      {unread > 99 ? '99+' : unread}
                    </motion.span>
                  )}
                </AnimatePresence>
              </div>
              <span
                className="text-[9px] font-black uppercase tracking-wider max-w-[56px] truncate text-center"
                style={{ color: 'var(--chat-text)', opacity: 0.75 }}
              >
                {user.username}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
});
// ───────────────────────────────────────────────────────────────────────────

const themeColorMap = {
  gamer: "#ff2d78",
  pastel: "rgba(255,142,200,0.2)",
  default: "#7c3aed"
};

const itemVariants = {
  hidden: { opacity: 0, y: 20, scale: 0.95 },
  visible: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: {
      duration: 0.5,
      ease: "easeOut",
    },
  },
};

const StarryBackground = memo(() => (
  <div className="absolute inset-0 overflow-hidden pointer-events-none opacity-40">
    {[...Array(20)].map((_, i) => (
      <motion.div
        key={i}
        className="absolute rounded-full bg-white"
        style={{
          width: Math.random() * 1.5 + 0.5,
          height: Math.random() * 1.5 + 0.5,
          left: `${Math.random() * 100}%`,
          top: `${Math.random() * 100}%`,
        }}
        animate={{ opacity: [0.2, 0.5, 0.2] }}
        transition={{ duration: Math.random() * 3 + 2, repeat: Infinity }}
      />
    ))}
  </div>
));


const NoChatSelected = () => {
  const navigate = useNavigate();
  const { theme } = useThemeStore();
  const addContact = useChatStore((s) => s.addContact);
  const users = useChatStore((s) => s.users);
  const contactList = useChatStore((s) => s.contactList);

  const [showAddContactModal, setShowAddContactModal] = useState(false);
  const [newContactHandle, setNewContactHandle] = useState("");
  const [isAdding, setIsAdding] = useState(false);

  const handleAddContactSubmit = async (e) => {
    e.preventDefault();
    const trimmed = newContactHandle.trim();
    if (!trimmed) {
      toast.error("Please enter a handle");
      return;
    }

    const candidate = users.find(
      (u) => (u.normalizedHandle || "").toLowerCase() === trimmed.toLowerCase() || u.username.toLowerCase() === trimmed.toLowerCase(),
    );

    if (candidate && contactList?.includes(candidate._id.toString())) {
      toast.error("Contact already in list");
      return;
    }

    setIsAdding(true);
    try {
      await addContact(trimmed);
      setNewContactHandle("");
      setShowAddContactModal(false);
    } catch (err) {
      // Handled in store
    } finally {
      setIsAdding(false);
    }
  };

  const infoBoxes = useMemo(() => [
    {
      id: 2,
      icon: Flame,
      title: "Community Feed",
      description: "Explore discussions, nested threads, and realtime votes.",
      action: () => navigate("/feed"),
      colors: { gamer: "#ff4500", pastel: "rgba(255,107,74,0.2)", default: "#e05338" }
    },
    {
      id: 3,
      icon: UserPlus,
      title: "Add Contact",
      description: "Connect instantly with a friend by their username or ID",
      action: () => setShowAddContactModal(true),
      colors: { gamer: "#ff7a00", pastel: "rgba(255,204,136,0.3)", default: "#fb923c" }
    },
    {
      id: 4,
      icon: Settings,
      title: "Customize",
      description: "Configure your orbit behavior and preferences",
      action: () => navigate("/settings"),
      colors: { gamer: "#00cfff", pastel: "rgba(136,255,204,0.2)", default: "#0ea5e9" }
    },
  ], [navigate]);

  const containerVariants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        staggerChildren: 0.1,
        delayChildren: 0.2,
      },
    },
  };

  const { nexusActionView, setNexusActionView } = useNexusStore();

  const accentColor = useMemo(() => {
    if (theme === 'gamer-high-energy') return '#00ff66';
    if (theme === 'neon-cyberpunk') return '#b026ff';
    if (theme === 'amoled-dark') return '#00d4ff';
    if (theme === 'light') return '#b08d57';
    if (theme === 'pastel-dream') return '#d060a8';
    return '#7c3aed';
  }, [theme]);

  if (theme === "pastel-dream") {
    return (
      <div className="w-full h-full p-0 bg-transparent overflow-auto relative">
        <TruePastelDashboard onAddContact={() => setShowAddContactModal(true)} />
        <AnimatePresence>
          {showAddContactModal && (
            <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
              {/* Backdrop */}
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setShowAddContactModal(false)}
                className="absolute inset-0 bg-black/60 backdrop-blur-md"
              />

              {/* Modal Body */}
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 20 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 20 }}
                className="relative w-full max-w-md p-6 rounded-2xl border overflow-hidden shadow-2xl z-10"
                style={{
                  background: "linear-gradient(135deg, #ffdcf3 0%, #fef4f9 100%)",
                  borderColor: "rgba(255, 142, 200, 0.4)",
                  color: "#ff479c",
                  boxShadow: "0 20px 40px rgba(255, 150, 200, 0.2)",
                }}
              >
                {/* Close Button */}
                <button
                  onClick={() => setShowAddContactModal(false)}
                  className="absolute top-4 right-4 p-1.5 rounded-lg hover:bg-[var(--chat-text)]/10 transition-colors"
                  style={{ color: "#ff85cc" }}
                >
                  <Plus className="size-5 rotate-45" />
                </button>

                <div className="relative z-10 flex flex-col gap-4">
                  <div className="flex items-center gap-3">
                    <div
                      className="p-2.5 rounded-xl flex items-center justify-center"
                      style={{
                        background: "rgba(255, 71, 156, 0.1)",
                        color: "#ff479c",
                        border: "1.5px solid rgba(255, 71, 156, 0.3)",
                      }}
                    >
                      <UserPlus className="size-5" />
                    </div>
                    <div>
                      <h2
                        className="text-lg font-black uppercase tracking-wider"
                        style={{
                          fontFamily: "'Nunito', sans-serif",
                        }}
                      >
                        Add Contact 🎀
                      </h2>
                      <p className="text-xs text-[#e8338a] font-medium">
                        Enter orbit handle to expand your pastel orbit!
                      </p>
                    </div>
                  </div>

                  <form onSubmit={handleAddContactSubmit} className="flex flex-col gap-4">
                    <div className="flex flex-col gap-1.5">
                      <label
                        className="text-[10px] font-black uppercase tracking-widest text-[#ff85cc]"
                        style={{
                          fontFamily: "'Nunito', sans-serif",
                        }}
                      >
                        ORBIT HANDLE
                      </label>
                      <input
                        autoFocus
                        type="text"
                        placeholder="e.g. sweet_cipher#1000"
                        value={newContactHandle}
                        onChange={(e) => setNewContactHandle(e.target.value)}
                        className="w-full px-4 py-3 rounded-xl border outline-none font-bold text-sm transition-all duration-300"
                        style={{
                          background: "#ffffff",
                          borderColor: "rgba(255, 142, 200, 0.4)",
                          color: "#9c27b0",
                        }}
                        onFocus={(e) => {
                          e.currentTarget.style.borderColor = "#ff479c";
                          e.currentTarget.style.boxShadow = "0 0 10px rgba(255, 71, 156, 0.3)";
                        }}
                        onBlur={(e) => {
                          e.currentTarget.style.borderColor = "rgba(255, 142, 200, 0.4)";
                          e.currentTarget.style.boxShadow = "none";
                        }}
                      />
                    </div>

                    <div className="flex items-center justify-end gap-3 mt-2">
                      <button
                        type="button"
                        onClick={() => setShowAddContactModal(false)}
                        className="px-4 py-2.5 rounded-xl font-black text-xs uppercase tracking-widest transition-all"
                        style={{
                          color: "#ff85cc",
                          background: "transparent",
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isAdding}
                        className="px-5 py-2.5 rounded-xl font-black text-xs uppercase tracking-widest transition-all shadow-lg active:scale-95"
                        style={{
                          background: isAdding ? "rgba(255, 142, 200, 0.2)" : "linear-gradient(135deg, #ff479c, #e860ff)",
                          color: "#ffffff",
                          boxShadow: isAdding ? "none" : "0 4px 15px rgba(255, 71, 156, 0.4)",
                          cursor: isAdding ? "default" : "pointer",
                        }}
                      >
                        {isAdding ? "CONNECTING..." : "ADD CONTACT"}
                      </button>
                    </div>
                  </form>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </div>
    );
  }

  // All other themes (gamer, amoled, dark, neon) use the default dashboard content 
  // if no chat is selected. The shell is already provided by the theme loader.

  return (
    <div className="w-full h-full flex flex-col items-center justify-center p-4 bg-transparent overflow-auto relative">
      {theme === "light" ? (
        <>
          <GlowCurve />
          <FloatingDust />
        </>
      ) : (
        <StarryBackground />
      )}

      {nexusActionView ? (
        <div style={{ position: "absolute", inset: 0, zIndex: 10 }}>
          <NexusActionOverlay mode={nexusActionView} onClose={() => setNexusActionView(null)} inline={true} />
        </div>
      ) : (
        <motion.div
          initial="hidden"
          animate="visible"
          variants={containerVariants}
          className="w-full max-w-4xl flex flex-col items-center justify-center relative min-h-0"
        >
          <ThemeMainContainer>
            <>
              <motion.div variants={itemVariants} className="text-left w-full">
                <div className="flex items-center gap-3 mb-2">
                  <div className="h-0.5 w-12 bg-[var(--text-secondary)]/60 rounded-full" />
                  <span className="text-[10px] font-black uppercase tracking-[0.3em] text-[var(--chat-text)] opacity-90" style={{ textShadow: '0 0 10px rgba(255,255,255,0.5)' }}>Status: Online</span>
                </div>
                <h1 className="text-4xl font-black tracking-tight text-[var(--chat-text)] uppercase leading-none" style={{ textShadow: '0 0 20px rgba(255,255,255,0.6)' }}>Welcome to Orbit</h1>
                <p className="text-[var(--chat-text)] opacity-80 text-xs mt-3 max-w-md font-bold">Choose a pathway to begin your mission.</p>
                {/* ── Quick Orbit Access Ring ── */}
                <QuickAccessRing />
              </motion.div>

              <motion.div variants={containerVariants} className="w-full mt-6">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 w-full">
                  {infoBoxes.map((box) => {
                    const Icon = box.icon;
                    return (
                      <motion.div key={box.id} variants={itemVariants} style={{ backfaceVisibility: "hidden", willChange: "transform" }}>
                        <ThemeCardWrapper 
                          themeColorMap={{ gamer: box.colors.gamer, pastel: box.colors.pastel, default: box.colors.default }}
                          onClick={box.action}
                          className="flex flex-col h-full min-h-[160px] p-6 relative justify-between overflow-hidden cursor-pointer"
                        >
                          <div className="relative z-10 flex items-center justify-between mb-4">
                            <div className={`flex h-12 w-12 items-center justify-center rounded-2xl ${theme === "light" ? "bg-[var(--chat-primary)]/10" : "bg-[var(--chat-text)]/10"} shadow-inner relative z-10`}>
                              <Icon className={`size-6 ${theme === "light" ? "text-[color-mix(in srgb,var(--color-base-content) 50%,transparent)]" : "text-[var(--chat-text)] opacity-80"}`} />
                              {/* Inject Screenshot Badge for Notifications */}
                              {theme === "light" && box.id === 3 && (
                                <div className="absolute -top-1.5 -right-1.5 bg-[#8b7355] text-[#f8f6f0] text-[10px] font-bold w-[18px] h-[18px] flex items-center justify-center rounded-full border-2 border-[#f8f6f0] shadow-sm">3</div>
                              )}
                            </div>
                            
                            {/* Decorative Network Graph matching exactly the image for box.id===2 */}
                            {theme === "light" && box.id === 2 && (
                              <svg className="absolute top-1/2 left-10 -translate-y-1/2 w-40 h-20 opacity-60 pointer-events-none z-0" viewBox="0 0 100 60">
                                <path d="M0,30 L20,15 L40,40 L60,10 L80,35 L100,20" fill="none" stroke="var(--chat-primary)" strokeWidth="1" strokeDasharray="3 2" />
                                <circle cx="20" cy="15" r="2.5" fill="none" stroke="var(--chat-primary)" strokeWidth="1" />
                                <circle cx="40" cy="40" r="2.5" fill="var(--chat-primary)" />
                                <circle cx="60" cy="10" r="2.5" fill="none" stroke="var(--chat-primary)" strokeWidth="1" />
                                <circle cx="80" cy="35" r="2.5" fill="var(--chat-primary)" />
                                <circle cx="100" cy="20" r="2.5" fill="none" stroke="var(--chat-primary)" strokeWidth="1" />
                                <path d="M20,15 L40,10 L60,10" fill="none" stroke="var(--chat-primary)" strokeWidth="0.5" />
                                <path d="M40,40 L80,35" fill="none" stroke="var(--chat-primary)" strokeWidth="0.5" />
                              </svg>
                            )}
                          </div>
                          <div>
                            <h3 className="text-sm font-black tracking-widest mb-2 uppercase text-[var(--chat-text)] flex items-center gap-2">
                              {box.title}
                              {box.locked && <Lock className="size-3 text-[var(--chat-muted)]" />}
                            </h3>
                            <p className="text-xs text-[var(--chat-muted)] leading-relaxed font-bold">{box.description}</p>
                          </div>
                          <div className="mt-auto pt-4 flex items-center justify-end">
                            <div className="h-px flex-1 bg-[var(--chat-border)]" />
                            <Zap className="ml-4 size-3 text-[var(--chat-muted)]" />
                          </div>
                        </ThemeCardWrapper>
                      </motion.div>
                    );
                  })}
                </div>
              </motion.div>
            </>
          </ThemeMainContainer>
        </motion.div>
      )}

      {/* Elegant Theme-Aware Add Contact Modal */}
      <AnimatePresence>
        {showAddContactModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            {/* Backdrop */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowAddContactModal(false)}
              className="absolute inset-0 bg-black/60 backdrop-blur-md"
            />

            {/* Modal Body */}
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative w-full max-w-md p-6 rounded-2xl border overflow-hidden shadow-2xl z-10"
              style={
                theme === "light"
                  ? {
                      background: "linear-gradient(135deg, #fcfbf7 0%, #f7f3e8 100%)",
                      borderColor: "rgba(176,141,87,0.3)",
                      color: "#5c4a2a",
                      boxShadow: "0 20px 40px rgba(176,141,87,0.15)",
                    }
                  : {
                      background: "rgba(10, 10, 15, 0.95)",
                      borderColor: `${accentColor}33`,
                      color: "var(--chat-text)",
                      boxShadow: `0 0 30px ${accentColor}15`,
                    }
              }
            >
              {/* Starry highlight overlay for dark theme */}
              {theme !== "light" && <StarryBackground />}

              {/* Close Button */}
              <button
                onClick={() => setShowAddContactModal(false)}
                className="absolute top-4 right-4 p-1.5 rounded-lg hover:bg-[var(--chat-text)]/10 transition-colors"
                style={{ color: "var(--chat-muted)" }}
              >
                <Plus className="size-5 rotate-45" />
              </button>

              <div className="relative z-10 flex flex-col gap-4">
                <div className="flex items-center gap-3">
                  <div
                    className="p-2.5 rounded-xl flex items-center justify-center"
                    style={{
                      background: `${accentColor}15`,
                      color: accentColor,
                      border: `1.5px solid ${accentColor}30`,
                    }}
                  >
                    <UserPlus className="size-5" />
                  </div>
                  <div>
                    <h2
                      className="text-lg font-black uppercase tracking-wider"
                      style={{
                        fontFamily: theme === "light" ? "'Josefin Sans', sans-serif" : "'Orbitron', sans-serif",
                      }}
                    >
                      Add Contact
                    </h2>
                    <p className="text-xs text-[var(--chat-muted)] font-medium">
                      Enter orbit handle to expand your orbit network.
                    </p>
                  </div>
                </div>

                <form onSubmit={handleAddContactSubmit} className="flex flex-col gap-4">
                  <div className="flex flex-col gap-1.5">
                    <label
                      className="text-[10px] font-black uppercase tracking-widest text-[var(--chat-muted)]"
                      style={{
                        fontFamily: theme === "light" ? "'Josefin Sans', sans-serif" : "'Share Tech Mono', sans-serif",
                      }}
                    >
                      ORBIT HANDLE
                    </label>
                    <input
                      autoFocus
                      type="text"
                      placeholder="e.g. cipher_one#1000"
                      value={newContactHandle}
                      onChange={(e) => setNewContactHandle(e.target.value)}
                      className="w-full px-4 py-3 rounded-xl border outline-none font-bold text-sm transition-all duration-300"
                      style={
                        theme === "light"
                          ? {
                              background: "#ffffff",
                              borderColor: "rgba(176,141,87,0.3)",
                              color: "#5c4a2a",
                            }
                          : {
                              background: "rgba(0, 0, 0, 0.6)",
                              borderColor: `${accentColor}40`,
                              color: "var(--chat-text)",
                            }
                      }
                      onFocus={(e) => {
                        e.currentTarget.style.borderColor = accentColor;
                        e.currentTarget.style.boxShadow = `0 0 10px ${accentColor}30`;
                      }}
                      onBlur={(e) => {
                        e.currentTarget.style.borderColor = theme === "light" ? "rgba(176,141,87,0.3)" : `${accentColor}40`;
                        e.currentTarget.style.boxShadow = "none";
                      }}
                    />
                  </div>

                  <div className="flex items-center justify-end gap-3 mt-2">
                    <button
                      type="button"
                      onClick={() => setShowAddContactModal(false)}
                      className="px-4 py-2.5 rounded-xl font-black text-xs uppercase tracking-widest transition-all"
                      style={{
                        color: "var(--chat-muted)",
                        background: "transparent",
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isAdding}
                      className="px-5 py-2.5 rounded-xl font-black text-xs uppercase tracking-widest transition-all shadow-lg active:scale-95"
                      style={{
                        background: isAdding ? "rgba(var(--chat-muted-rgb), 0.2)" : accentColor,
                        color: theme === "light" ? "#fcfbf7" : "#000",
                        boxShadow: isAdding ? "none" : `0 4px 15px ${accentColor}40`,
                        cursor: isAdding ? "default" : "pointer",
                      }}
                    >
                      {isAdding ? "CONNECTING..." : "ADD CONTACT"}
                    </button>
                  </div>
                </form>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default NoChatSelected;
