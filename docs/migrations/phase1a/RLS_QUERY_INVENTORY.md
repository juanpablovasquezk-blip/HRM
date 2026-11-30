# Inventario de consultas con cliente de usuario frente a RLS (Fase 1A)

Generado: 2026-11-30T15:22:37.774Z · matriz de políticas: 2026-11-28T03:26:07.069Z

> Clasificación **estática** contra la matriz REAL de políticas (UP 1A.1). Criterio de aceptación: pruebas con RLS real, no este análisis.

**Totales:** 50 archivos · 326 consultas · OK 209 · PARCIAL 17 · ROTO 0 · MIGRADO 100

## Por módulo

| Módulo | Archivos | Consultas | OK | Parcial | Degradado | Roto | Migrado |
| :--- | -: | -: | -: | -: | -: | -: | -: |
| Bonos | 1 | 1 | 1 | 0 | 0 | 0 | 0 |
| Dashboard | 1 | 15 | 0 | 0 | 0 | 0 | 15 |
| Documentos | 3 | 5 | 4 | 0 | 0 | 0 | 1 |
| EPP | 1 | 33 | 30 | 0 | 0 | 0 | 3 |
| Ausencias | 2 | 2 | 0 | 0 | 0 | 0 | 2 |
| Personal | 10 | 47 | 9 | 0 | 0 | 0 | 38 |
| Reportes | 6 | 8 | 6 | 0 | 0 | 0 | 2 |
| Transporte | 4 | 12 | 3 | 0 | 0 | 0 | 9 |
| Configuración | 7 | 25 | 25 | 0 | 0 | 0 | 0 |
| Turnos / Roster | 9 | 131 | 127 | 0 | 0 | 0 | 4 |
| Aplicación Supervisor | 1 | 25 | 0 | 0 | 0 | 0 | 25 |
| Mi Turno / Trabajador | 1 | 18 | 4 | 14 | 0 | 0 | 0 |
| Otros | 1 | 1 | 0 | 0 | 0 | 0 | 1 |
| Compartido (cliente) | 1 | 1 | 0 | 1 | 0 | 0 | 0 |
| Guardias de autenticación | 2 | 2 | 0 | 2 | 0 | 0 | 0 |

## Por archivo (solo con consultas ROTO o DEGRADADO)

| Archivo | Módulo | Consultas | Roto | Degradado | Tablas afectadas | Roles afectados |
| :--- | :--- | -: | -: | -: | :--- | :--- |
| `src/app/(worker)/actions.ts` | Mi Turno / Trabajador | 18 | 0 | 14 |  |  |
| `src/hooks/use-user.ts` | Compartido (cliente) | 1 | 0 | 1 |  |  |
| `src/lib/auth/action-guard.ts` | Guardias de autenticación | 1 | 0 | 1 |  |  |
| `src/lib/auth/api-guard.ts` | Guardias de autenticación | 1 | 0 | 1 |  |  |

## Detalle de consultas ROTO y DEGRADADO

| Estado | Archivo:línea | Función | Op | Tabla (+embebidas) | Guardia | Roles afectados |
| :-: | :--- | :--- | :-: | :--- | :--- | :--- |
