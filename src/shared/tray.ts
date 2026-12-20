export const TEMPORARY_DISABLES = [
	{ label: "disable15", minutes: 15 },
	{ label: "disable1h", minutes: 60 },
	{ label: "disable2h", minutes: 120 },
] as const

export const TRAY_LABELS = {
	en: {
		open: "Open VLC Discord RP",
		minimize: "Minimize to Tray",
		start: "Start with System",
		richPresence: "Rich Presence",
		richPresenceOff: "Rich Presence (off)",
		richPresenceUntil: "Rich Presence (off until {time})",
		disable15: "Disable for 15 minutes",
		disable1h: "Disable for 1 hour",
		disable2h: "Disable for 2 hours",
		exit: "Exit",
	},
	es: {
		open: "Abrir VLC Discord RP",
		minimize: "Minimizar a la bandeja",
		start: "Iniciar con Windows",
		richPresence: "Actividad de Discord",
		richPresenceOff: "Actividad de Discord (desactivada)",
		richPresenceUntil: "Actividad de Discord (desactivada hasta las {time})",
		disable15: "Desactivar durante 15 minutos",
		disable1h: "Desactivar durante 1 hora",
		disable2h: "Desactivar durante 2 horas",
		exit: "Salir",
	},
} as const
