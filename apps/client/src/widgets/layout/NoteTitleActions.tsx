import "./NoteTitleActions.css";

import { EditedNotesResponse } from "@triliumnext/commons";
import { useEffect, useState } from "preact/hooks";

import NoteContext from "../../components/note_context";
import FNote from "../../entities/fnote";
import froca from "../../services/froca";
import { t } from "../../services/i18n";
import server from "../../services/server";
import { checkFullHeight, getExtendedWidgetType } from "../NoteDetail";
import { usePromotedAttributeData } from "../promoted_attribute_cells";
import Collapsible, { ExternallyControlledCollapsible } from "../react/Collapsible";
import { useTriliumEvent } from "../react/hooks/events";
import { useNoteLabel, useNoteProperty } from "../react/hooks/note";
import { useTriliumOption, useTriliumOptionBool } from "../react/hooks/options";
import { useNoteContext } from "../react/hooks/note_context";
import { WithLazyModule } from "../react/LazyComponent";
import { NewNoteLink } from "../react/NoteLink";
import PinnedAttachments from "./PinnedAttachments";

const loadSearchDefinition = () => import("../search/SearchDefinition");
const loadNoteTypeSwitcher = () => import("./NoteTypeSwitcher");
const loadPromotedAttributes = () => import("../PromotedAttributes");
const loadJournalNavigation = () => import("./JournalNavigation");
const loadCaiusNudgeBar = () => import("./CaiusNudgeBar");

export default function NoteTitleActions() {
    const { note, ntxId, componentId, noteContext, viewScope } = useNoteContext();
    const noteType = useNoteProperty(note, "type");
    const { isDayNote, isPeriodNote } = useJournalPeriod(note);
    const isDefaultView = !viewScope?.viewMode || viewScope.viewMode === "default";
    const [ noteTitleStyle ] = useTriliumOption("noteTitleStyle");

    return (
        <div className="title-actions">
            <PromotedAttributes note={note} componentId={componentId} noteContext={noteContext} />
            {noteType === "search" && <SearchProperties note={note} ntxId={ntxId} />}
            {isPeriodNote && (
                <WithLazyModule load={loadJournalNavigation}>
                    {({ default: JournalNavigation }) => <JournalNavigation note={note} />}
                </WithLazyModule>
            )}
            {isDayNote && (
                <WithLazyModule load={loadCaiusNudgeBar}>
                    {({ default: CaiusNudgeBar }) => <CaiusNudgeBar note={note} />}
                </WithLazyModule>
            )}
            {isDefaultView && note && <PinnedAttachments note={note} />}
            <EditedNotes />
            {isDefaultView && noteTitleStyle !== "compact" && noteType === "text" && (
                <WithLazyModule load={loadNoteTypeSwitcher}>
                    {({ default: NoteTypeSwitcher }) => <NoteTypeSwitcher note={note} />}
                </WithLazyModule>
            )}
        </div>
    );
}

/**
 * Whether `note` is the Journal note of a day, or of any period. The journal navigation and Caius's
 * bar show on these alone, so their modules load with the first such note.
 */
function useJournalPeriod(note: FNote | null | undefined) {
    const [ dateNote ] = useNoteLabel(note, "dateNote");
    const [ weekNote ] = useNoteLabel(note, "weekNote");
    const [ monthNote ] = useNoteLabel(note, "monthNote");
    const [ quarterNote ] = useNoteLabel(note, "quarterNote");
    const [ yearNote ] = useNoteLabel(note, "yearNote");
    return {
        isDayNote: !!dateNote,
        isPeriodNote: !!(dateNote || weekNote || monthNote || quarterNote || yearNote)
    };
}

function SearchProperties({ note, ntxId }: { note: FNote | null | undefined, ntxId: string | null | undefined }) {
    return (note &&
        <Collapsible
            title={t("search_definition.search_parameters")}
            initiallyExpanded={note.isInHiddenSubtree()} // not saved searches
        >
            <WithLazyModule load={loadSearchDefinition}>
                {({ default: SearchDefinition }) => <SearchDefinition note={note} ntxId={ntxId} />}
            </WithLazyModule>
        </Collapsible>
    );
}

function PromotedAttributes({ note, componentId, noteContext }: {
    note: FNote | null | undefined,
    componentId: string,
    noteContext: NoteContext | undefined
}) {
    const [ cells, setCells ] = usePromotedAttributeData(note, componentId, noteContext);
    const [ expanded, setExpanded ] = useState(false);

    useEffect(() => {
        getExtendedWidgetType(note, noteContext).then(extendedNoteType => {
            const fullHeight = checkFullHeight(noteContext, extendedNoteType);
            setExpanded(!fullHeight);
        });
    }, [ note, noteContext ]);

    // Keyboard shortcut.
    useTriliumEvent("toggleRibbonTabPromotedAttributes", ({ ntxId }) => {
        if (!noteContext || ntxId !== noteContext.ntxId) return;
        setExpanded(!expanded);
    });

    if (!cells?.length) return false;
    return (note && (
        <ExternallyControlledCollapsible
            key={note.noteId}
            title={t("note_title.promoted_attributes")}
            expanded={expanded} setExpanded={setExpanded}
        >
            <WithLazyModule load={loadPromotedAttributes}>
                {({ PromotedAttributesContent }) => (
                    <PromotedAttributesContent note={note} componentId={componentId} cells={cells} setCells={setCells} />
                )}
            </WithLazyModule>
        </ExternallyControlledCollapsible>
    ));
}

//#region Edited Notes
function EditedNotes() {
    const { note } = useNoteContext();
    const [ dateNote ] = useNoteLabel(note, "dateNote");
    const [ editedNotesOpenInRibbon ] = useTriliumOptionBool("editedNotesOpenInRibbon");
    // Fetched here rather than in the body, so the count is known while the section is closed.
    const editedNotes = useEditedNotes(dateNote ? note : null);

    return (note && dateNote &&
        <Collapsible
            className="edited-notes"
            title={editedNotes === undefined
                ? t("note_title.edited_notes")
                : t("note_title.edited_notes_count", { count: editedNotes.length })}
            initiallyExpanded={editedNotesOpenInRibbon}
        >
            <EditedNotesContent editedNotes={editedNotes} />
        </Collapsible>
    );
}

function EditedNotesContent({ editedNotes }: { editedNotes: EditedNotesResponse | undefined }) {
    return (editedNotes !== undefined &&
        (editedNotes.length > 0 ? editedNotes.map(editedNote => (
            <NewNoteLink
                key={editedNote.noteId}
                className="badge"
                notePath={editedNote.noteId}
                showNoteIcon
            />
        )) : (
            <div className="no-edited-notes-found">{t("edited_notes.no_edited_notes_found")}</div>
        )));
}

function useEditedNotes(note: FNote | null | undefined) {
    const [ editedNotes, setEditedNotes ] = useState<EditedNotesResponse>();

    useEffect(() => {
        // Drop the previous note's list first, so neither it nor its count shows under this note
        // while the fetch is in flight; a fetch the note has moved on from is discarded as well.
        setEditedNotes(undefined);
        if (!note) return;
        let stale = false;
        server.get<EditedNotesResponse>(`edited-notes/${note.getLabelValue("dateNote")}`).then(async editedNotes => {
            editedNotes = editedNotes.filter((n) => n.noteId !== note.noteId);
            const noteIds = editedNotes.flatMap((n) => n.noteId);
            await froca.getNotes(noteIds, true); // preload all at once
            if (!stale) {
                setEditedNotes(editedNotes);
            }
        });
        return () => {
            stale = true;
        };
    }, [ note ]);

    return editedNotes;
}
//#endregion
