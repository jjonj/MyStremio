pub mod player;
pub use player::Player;
pub mod communication;
mod subtitle_encoding;
pub use communication::{
    CmdVal, InMsg, InMsgArgs, InMsgFn, MpvCmd, PlayerEnded, PlayerEvent, PlayerProprChange,
    PlayerResponse, PropKey, PropVal, StrProp,
};
#[cfg(test)]
mod communication_tests;
